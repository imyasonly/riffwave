import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  ShieldCheck,
  Star,
  Terminal,
  Trash2,
  Wifi,
  X,
  Zap,
} from "lucide-react";
import { Switch } from "@/components/ui";
import { useWorkbench } from "@/context/WorkbenchContext";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/keyboard";
import { riffwaveApi } from "@/lib/riffwave-api";
import type {
  AcpAgentStatusDto,
  DetectedCliDto,
  ImportSourceDto,
  ProviderConfigDto,
  ProviderHealthDto,
  ProviderProtocol,
  ProviderTestResultDto,
} from "@/types/riffwave";
import {
  badgeForProvider,
  CATEGORY_LABELS,
  extractDomainLabel,
  GALLERY_FILTER_TABS,
  isLocalProviderUrl,
  POPULAR_PRESET_IDS,
  PROTOCOL_LABELS,
  PROVIDER_CATALOG,
  type GalleryFilterTab,
  type ProviderCategory,
  type ProviderPresetTemplate,
} from "./providerCatalog";

const ACP_SUPERSEDES_CLI: Record<string, string> = {
  "acp:claude": "claude_code",
  "acp:codex": "codex_cli",
  "acp:dsh": "deepseek_harness",
  "acp:codebuddy": "work_buddy",
  "acp:opencode": "opencode",
};

type RightPanelView = "gallery" | "import" | "editor" | "cli";

interface UnifiedCliEntry {
  id: string;
  name: string;
  command: string;
  kind: "acp" | "cli";
  version?: string | null;
  path?: string | null;
  modelCount?: number;
  probing?: boolean;
  installHint?: string;
}

function classifyModelFamily(modelId: string): string {
  const s = modelId.toLowerCase();
  if (s.includes("claude")) return "Claude";
  if (
    s.includes("gpt") ||
    s.includes("chatgpt") ||
    /(^|[/:\-_])o[1-9]($|[/:\-_]|-mini|-pro|-preview)/.test(s) ||
    s.includes("dall-e") ||
    s.includes("whisper") ||
    s.includes("text-embedding")
  ) {
    return "OpenAI";
  }
  if (s.includes("gemini") || s.includes("imagen") || s.includes("veo") || s.includes("gemma")) {
    return "Gemini";
  }
  if (s.includes("deepseek")) return "DeepSeek";
  if (s.includes("qwen") || s.includes("qwq")) return "Qwen";
  if (s.includes("glm") || s.includes("chatglm") || s.includes("cogview")) return "GLM";
  if (s.includes("kimi") || s.includes("moonshot")) return "Kimi";
  if (s.includes("doubao") || s.includes("seed")) return "Doubao";
  if (s.includes("grok")) return "Grok";
  if (s.includes("llama") || s.includes("meta-llama")) return "Llama";
  if (s.includes("mistral") || s.includes("mixtral") || s.includes("codestral")) return "Mistral";
  if (s.includes("minimax") || s.includes("abab")) return "MiniMax";
  return "Other";
}

function healthBadgeMeta(
  h: ProviderHealthDto | undefined,
  tr: (zh: string, en: string) => string
): { label: string; color: string; bg: string } | null {
  if (!h || h.state === "healthy") return null;
  if (h.state === "auth_failed") {
    return { label: tr("密钥失效", "Auth Failed"), color: "var(--status-err)", bg: "var(--status-err-soft)" };
  }
  if (h.state === "quota_exhausted") {
    return {
      label: h.cooldownRemainingSecs > 0 ? tr(`额度不足 ${h.cooldownRemainingSecs}s`, `Quota ${h.cooldownRemainingSecs}s`) : tr("额度不足", "Quota Out"),
      color: "var(--status-warn)",
      bg: "var(--status-warn-soft)",
    };
  }
  return {
    label: h.cooldownRemainingSecs > 0 ? tr(`限流 ${h.cooldownRemainingSecs}s`, `Cooling ${h.cooldownRemainingSecs}s`) : tr("冷却中", "Cooling"),
    color: "var(--status-warn)",
    bg: "var(--status-warn-soft)",
  };
}

interface ProviderGalleryAndEditorProps {
  initialView?: RightPanelView;
}

export function ProviderGalleryAndEditor({ initialView }: ProviderGalleryAndEditorProps) {
  const { tr } = useI18n();
  const {
    providers,
    refreshProviders,
    gatewayStatus,
    refreshGatewayStatus,
    acpAgents,
    acpOptionsMap,
    probingAcpId,
    probeAcpAgent,
    clis,
    closeModelHub,
    setActiveTab,
    isTauri,
    notify,
  } = useWorkbench();

  const [healthMap, setHealthMap] = useState<Record<string, ProviderHealthDto>>({});
  const [selectedCliId, setSelectedCliId] = useState<string | null>(null);

  const loadHealth = useCallback(async () => {
    try {
      const snap = await riffwaveApi.getRouteHealth();
      const map: Record<string, ProviderHealthDto> = {};
      for (const p of snap.providers) map[p.providerId] = p;
      setHealthMap(map);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadHealth();
  }, [loadHealth, providers]);

  // Poll every 3s while any provider has an active cooldown countdown
  const hasCooling = useMemo(
    () =>
      Object.values(healthMap).some(
        (h) => (h.state === "cooling" || h.state === "quota_exhausted") && h.cooldownRemainingSecs > 0
      ),
    [healthMap]
  );

  useEffect(() => {
    if (!hasCooling) return;
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadHealth();
    }, 3000);
    return () => window.clearInterval(timer);
  }, [hasCooling, loadHealth]);

  const installedCliEntries = useMemo<UnifiedCliEntry[]>(() => {
    const out: UnifiedCliEntry[] = [];
    const seen = new Set<string>();
    const supersededLegacyIds = new Set<string>();
    for (const a of acpAgents as AcpAgentStatusDto[]) {
      if (!a.installed) continue;
      seen.add(a.id);
      const superseded = ACP_SUPERSEDES_CLI[a.id];
      if (superseded) supersededLegacyIds.add(superseded);
      out.push({
        id: a.id,
        name: a.name,
        command: `${a.command} ${a.args.join(" ")}`.trim(),
        kind: "acp",
        modelCount: acpOptionsMap[a.id]?.models?.options.length ?? 0,
        probing: probingAcpId === a.id,
        installHint: a.installHint,
      });
    }
    for (const c of clis as DetectedCliDto[]) {
      if (!c.installed || seen.has(c.id) || supersededLegacyIds.has(c.id)) continue;
      out.push({
        id: c.id,
        name: c.name,
        command: c.command,
        kind: "cli",
        version: c.version,
        path: c.path,
        installHint: c.installHint,
      });
    }
    return out;
  }, [acpAgents, acpOptionsMap, clis, probingAcpId]);

  const selectedCliEntry = useMemo(
    () => installedCliEntries.find((c) => c.id === selectedCliId) ?? null,
    [installedCliEntries, selectedCliId]
  );

  const handleResetHealth = async (providerId: string) => {
    try {
      const snap = await riffwaveApi.resetRouteHealth(providerId);
      const map: Record<string, ProviderHealthDto> = {};
      for (const p of snap.providers) map[p.providerId] = p;
      setHealthMap(map);
      notify("success", tr("已重置熔断与冷却状态", "Circuit breaker and cooldown reset"));
    } catch (err) {
      notify("error", tr("重置失败", "Reset failed"), String(err));
    }
  };

  const handleUseCliSubscription = (entry: UnifiedCliEntry) => {
    setActiveTab("ai");
    window.dispatchEvent(
      new CustomEvent("riffwave:select-ai-engine", {
        detail: { engineId: entry.id, name: entry.name },
      })
    );
    closeModelHub();
  };

  const [listQuery, setListQuery] = useState("");
  const [galleryQuery, setGalleryQuery] = useState("");
  const [galleryCategory, setGalleryCategory] = useState<GalleryFilterTab>("popular");
  const [cliDrawerOpen, setCliDrawerOpen] = useState(false);
  const apiKeyInputRef = useRef<HTMLInputElement>(null);
  const [rightView, setRightView] = useState<RightPanelView>(
    initialView ?? (providers.length === 0 ? "gallery" : "editor")
  );

  // Provider editor state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<ProviderProtocol>("anthropic_messages");
  const [baseUrl, setBaseUrl] = useState("https://api.anthropic.com");
  const [apiKey, setApiKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [extraKeysText, setExtraKeysText] = useState("");
  const [defaultModel, setDefaultModel] = useState("");
  const [modelList, setModelList] = useState<string[]>([]);
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [upstreamPickerOpen, setUpstreamPickerOpen] = useState(false);
  const [modelFilter, setModelFilter] = useState("");
  const [modelFamilyFilter, setModelFamilyFilter] = useState<string>("all");
  const [modelSelectionView, setModelSelectionView] = useState<"all" | "unselected" | "selected">("all");
  const [newModelInput, setNewModelInput] = useState("");
  const [fetchingModels, setFetchingModels] = useState(false);
  const [fetchModelsError, setFetchModelsError] = useState<string | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [priority, setPriority] = useState(1);
  const [timeoutSecs, setTimeoutSecs] = useState(120);
  const [enabled, setEnabled] = useState(true);
  const [savingProv, setSavingProv] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<ProviderTestResultDto | null>(null);

  // Local app import state
  const [importLoading, setImportLoading] = useState(false);
  const [importSources, setImportSources] = useState<ImportSourceDto[]>([]);
  const [importTab, setImportTab] = useState<string>("");
  const [importSelected, setImportSelected] = useState<Set<string>>(new Set());
  const [importing, setImporting] = useState(false);

  const loadProviderIntoForm = useCallback((p: ProviderConfigDto) => {
    setRightView("editor");
    setEditingId(p.id);
    setName(p.name);
    setProtocol(p.protocol);
    setBaseUrl(p.baseUrl);
    setApiKey("");
    setShowKey(false);
    setExtraKeysText("");
    setDefaultModel(p.defaultModel);
    const merged = Array.from(
      new Set([p.defaultModel, ...(p.models || [])].map((m) => m.trim()).filter(Boolean))
    );
    setModelList(merged);
    setFetchedModels([]);
    setUpstreamPickerOpen(false);
    setFetchModelsError(null);
    setModelFilter("");
    setModelFamilyFilter("all");
    setModelSelectionView("all");
    setNewModelInput("");
    setPriority(p.priority);
    setTimeoutSecs(p.timeoutSecs || 120);
    setEnabled(p.enabled);
    setAdvancedOpen(
      (p.extraApiKeysMasked?.length ?? 0) > 0 || Boolean(p.timeoutSecs && p.timeoutSecs !== 120)
    );
    setTestResult(null);
    setConfirmDeleteId(null);
  }, []);

  // Initialize form on mount
  useEffect(() => {
    if (providers.length === 0) {
      setRightView("gallery");
      setEditingId(null);
    } else if (!editingId) {
      loadProviderIntoForm(providers[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Return to gallery if the currently edited provider was removed externally
  useEffect(() => {
    if (rightView === "editor" && editingId && !providers.some((p) => p.id === editingId)) {
      setEditingId(null);
      setRightView("gallery");
    }
  }, [providers, editingId, rightView]);

  const applyPreset = (preset: ProviderPresetTemplate) => {
    setRightView("editor");
    setEditingId(null);
    setName(tr(preset.name, preset.nameEn ?? preset.name));
    setProtocol(preset.protocol);
    setBaseUrl(preset.baseUrl);
    setApiKey("");
    setShowKey(false);
    setExtraKeysText("");
    setDefaultModel(preset.defaultModel);
    setModelList(Array.from(new Set([preset.defaultModel, ...preset.models])));
    setFetchedModels([]);
    setUpstreamPickerOpen(false);
    setFetchModelsError(null);
    setModelFilter("");
    setModelFamilyFilter("all");
    setModelSelectionView("all");
    setNewModelInput("");
    setPriority(providers.length + 1);
    setTimeoutSecs(120);
    setEnabled(true);
    setAdvancedOpen(false);
    setTestResult(null);
    setConfirmDeleteId(null);
  };

  const openCustomEditor = (prefill?: { name?: string; baseUrl?: string }) => {
    setRightView("editor");
    setEditingId(null);
    setName(prefill?.name ?? "");
    setProtocol("openai_chat");
    setBaseUrl(prefill?.baseUrl ?? "https://");
    setApiKey("");
    setShowKey(false);
    setExtraKeysText("");
    setDefaultModel("");
    setModelList([]);
    setFetchedModels([]);
    setUpstreamPickerOpen(false);
    setFetchModelsError(null);
    setModelFilter("");
    setModelFamilyFilter("all");
    setModelSelectionView("all");
    setNewModelInput("");
    setPriority(providers.length + 1);
    setTimeoutSecs(120);
    setEnabled(true);
    setAdvancedOpen(false);
    setTestResult(null);
    setConfirmDeleteId(null);
  };

  const openImportView = async () => {
    setRightView("import");
    setImportLoading(true);
    try {
      const sources = await riffwaveApi.discoverLocalImports();
      setImportSources(sources);
      const firstWithItems =
        sources.find((s) => s.items.some((i) => !i.alreadyExists)) ??
        sources.find((s) => s.found) ??
        sources[0];
      if (firstWithItems) setImportTab(firstWithItems.id);
      const defaultPicks = new Set<string>();
      for (const s of sources) {
        for (const it of s.items) {
          if (!it.alreadyExists) defaultPicks.add(it.refId);
        }
      }
      setImportSelected(defaultPicks);
    } catch (err) {
      notify("error", tr("扫描本机配置失败", "Failed to scan local configs"), err instanceof Error ? err.message : String(err));
    } finally {
      setImportLoading(false);
    }
  };

  const handleApplyImports = async () => {
    if (importSelected.size === 0 || importing) return;
    setImporting(true);
    try {
      const updated = await riffwaveApi.applyLocalImports(Array.from(importSelected));
      await Promise.all([refreshProviders(), refreshGatewayStatus()]);
      notify("success", tr(`已从本机导入 ${importSelected.size} 个供应商配置`, `Imported ${importSelected.size} providers from local apps`));
      if (updated.length > 0) loadProviderIntoForm(updated[updated.length - 1]);
      else setRightView("gallery");
    } catch (err) {
      notify("error", tr("导入配置失败", "Import failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setImporting(false);
    }
  };

  const handleToggleProviderEnabled = async (p: ProviderConfigDto, nextEnabled: boolean) => {
    if (nextEnabled && !p.hasApiKey && !isLocalProviderUrl(p.baseUrl)) {
      loadProviderIntoForm(p);
      window.requestAnimationFrame(() => apiKeyInputRef.current?.focus());
      notify(
        "warn",
        tr("请先填写 API Key", "API key required"),
        tr(`远程供应商「${p.name}」需配置有效密钥后才能启用`, `Remote provider "${p.name}" requires an API key before enabling`)
      );
      return;
    }
    try {
      await riffwaveApi.upsertProvider({
        id: p.id,
        name: p.name,
        protocol: p.protocol,
        baseUrl: p.baseUrl,
        defaultModel: p.defaultModel,
        models: p.models,
        priority: p.priority,
        enabled: nextEnabled,
        timeoutSecs: p.timeoutSecs || 120,
      });
      await refreshProviders();
      if (editingId === p.id) setEnabled(nextEnabled);
      notify("info", nextEnabled ? tr(`已启用「${p.name}」`, `Enabled "${p.name}"`) : tr(`已停用「${p.name}」`, `Disabled "${p.name}"`));
    } catch (err) {
      notify("error", tr("切换状态失败", "Failed to toggle status"), err instanceof Error ? err.message : String(err));
    }
  };

  const handleFetchModels = async () => {
    if (!baseUrl.trim()) {
      notify("warn", tr("请先填写 Base URL", "Enter Base URL first"));
      return;
    }
    setFetchingModels(true);
    setFetchModelsError(null);
    try {
      const list = await riffwaveApi.fetchProviderModels({
        providerId: editingId ?? undefined,
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
      });
      const uniqueFetched = Array.from(new Set(list.map((m) => m.trim()).filter(Boolean)));
      setFetchedModels(uniqueFetched);
      setUpstreamPickerOpen(true);
      setModelFamilyFilter("all");
      setModelSelectionView("all");
      // Merge newly fetched models softly only when user has no models selected yet.
      if (modelList.length === 0 && uniqueFetched.length > 0) {
        const seed = uniqueFetched.slice(0, 6);
        setModelList(seed);
        if (!defaultModel.trim()) setDefaultModel(seed[0]);
      }
      notify(
        "success",
        tr(`成功拉取 ${uniqueFetched.length} 个上游模型`, `Fetched ${uniqueFetched.length} upstream models`),
        tr("可在下方按系列筛选或搜索并勾选需要启用的模型", "Filter by family or search below to select models")
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setFetchModelsError(msg);
      notify("error", tr("拉取模型失败", "Failed to fetch models"), msg);
    } finally {
      setFetchingModels(false);
    }
  };

  const toggleModelChip = (id: string) => {
    setModelList((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((m) => m !== id);
        if (defaultModel === id) setDefaultModel(next[0] ?? "");
        return next;
      }
      const next = [...prev, id];
      if (!defaultModel.trim()) setDefaultModel(id);
      return next;
    });
  };

  const addCustomModel = (overrideText?: string) => {
    const raw = (overrideText ?? newModelInput).trim();
    if (!raw) return;
    const ids = raw
      .split(/[\n,，\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (ids.length === 0) return;
    setModelList((prev) => {
      const next = [...prev];
      for (const id of ids) {
        if (!next.includes(id)) next.push(id);
      }
      return next;
    });
    if (!defaultModel.trim()) setDefaultModel(ids[0]);
    if (!overrideText) setNewModelInput("");
  };

  const selectAllFilteredUpstream = (ids: string[]) => {
    if (ids.length === 0) return;
    setModelList((prev) => {
      const set = new Set(prev);
      for (const id of ids) set.add(id);
      const next = Array.from(set);
      if (!defaultModel.trim() && next.length > 0) setDefaultModel(next[0]);
      return next;
    });
  };

  const unselectAllFilteredUpstream = (ids: string[]) => {
    if (ids.length === 0) return;
    const removeSet = new Set(ids);
    setModelList((prev) => {
      const next = prev.filter((m) => !removeSet.has(m));
      if (removeSet.has(defaultModel)) setDefaultModel(next[0] ?? "");
      return next;
    });
  };

  const handleSaveProvider = async (e: React.FormEvent) => {
    e.preventDefault();
    const finalDefault = defaultModel.trim() || modelList[0] || "";
    if (!name.trim() || !baseUrl.trim() || !finalDefault) {
      notify("warn", tr("请补全必填字段", "Missing required fields"), tr("名称、Base URL 和至少一个默认模型均不能为空。", "Name, Base URL, and at least one default model are required."));
      return;
    }
    const extraApiKeys = extraKeysText
      .split(/[\n,]/)
      .map((k) => k.trim())
      .filter(Boolean);
    const isLocal = isLocalProviderUrl(baseUrl);
    const existingHasKey = editingId
      ? Boolean(providers.find((p) => p.id === editingId)?.hasApiKey)
      : false;
    const hasAnyKey = apiKey.trim().length > 0 || extraApiKeys.length > 0 || existingHasKey;
    if (!isLocal && enabled && !hasAnyKey) {
      apiKeyInputRef.current?.focus();
      notify(
        "warn",
        tr("请先填写 API Key", "API key required"),
        tr(
          "远程接口未配置密钥无法启用；请填入密钥后再保存，或先关闭「启用」开关暂存。",
          "Remote endpoints require an API key to enable. Enter a key or turn off Enabled to save as draft."
        )
      );
      return;
    }
    setSavingProv(true);
    try {
      const mergedModels = Array.from(new Set([finalDefault, ...modelList].filter(Boolean)));
      const updated = await riffwaveApi.upsertProvider({
        id: editingId ?? undefined,
        name: name.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey: apiKey.trim() || undefined,
        extraApiKeys: extraApiKeys.length > 0 ? extraApiKeys : undefined,
        defaultModel: finalDefault,
        models: mergedModels,
        priority: Number(priority) || 1,
        enabled,
        timeoutSecs: Number(timeoutSecs) || 120,
      });
      await Promise.all([refreshProviders(), refreshGatewayStatus()]);
      const saved =
        (editingId && updated.find((p) => p.id === editingId)) || updated[updated.length - 1];
      if (saved) loadProviderIntoForm(saved);
      notify("success", editingId ? tr("供应商配置已更新", "Provider updated") : tr("已新增模型供应商", "Provider added"), name.trim());
    } catch (err) {
      notify("error", tr("保存失败", "Save failed"), err instanceof Error ? err.message : String(err));
    } finally {
      setSavingProv(false);
    }
  };

  const handleDeleteProvider = async (id: string) => {
    try {
      const updated = await riffwaveApi.deleteProvider(id);
      await Promise.all([refreshProviders(), refreshGatewayStatus()]);
      setConfirmDeleteId(null);
      if (editingId === id) {
        if (updated.length > 0) loadProviderIntoForm(updated[0]);
        else {
          setEditingId(null);
          setRightView("gallery");
        }
      }
      notify("info", tr("已删除模型供应商", "Provider deleted"));
    } catch (err) {
      notify("error", tr("删除失败", "Delete failed"), String(err));
    }
  };

  const handleTestProvider = async (id: string) => {
    setTestingId(id);
    setTestResult(null);
    try {
      const res = await riffwaveApi.testProvider(id);
      setTestResult(res);
      notify(res.ok ? "success" : "error", res.ok ? tr("连通测试通过", "Connection test passed") : tr("连通测试失败", "Connection test failed"), res.message);
    } catch (err) {
      notify("error", tr("测试异常", "Connection test error"), err instanceof Error ? err.message : String(err));
    } finally {
      setTestingId(null);
    }
  };

  const filteredProviders = useMemo(() => {
    const q = listQuery.trim().toLowerCase();
    if (!q) return providers;
    return providers.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.baseUrl.toLowerCase().includes(q) ||
        p.defaultModel.toLowerCase().includes(q)
    );
  }, [providers, listQuery]);

  const existingDomains = useMemo(
    () => new Set(providers.map((p) => extractDomainLabel(p.baseUrl).toLowerCase())),
    [providers]
  );

  const categoryCounts = useMemo(() => {
    const counts: Record<GalleryFilterTab, number> = {
      popular: POPULAR_PRESET_IDS.length,
      coding_plan: 0,
      official: 0,
      relay: 0,
      local: 0,
      all: PROVIDER_CATALOG.length,
    };
    for (const p of PROVIDER_CATALOG) counts[p.category] += 1;
    return counts;
  }, []);

  const searchResults = useMemo(() => {
    const q = galleryQuery.trim().toLowerCase();
    if (!q) return [];
    return PROVIDER_CATALOG.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.nameEn && p.nameEn.toLowerCase().includes(q)) ||
        p.domain.toLowerCase().includes(q) ||
        p.tagline.toLowerCase().includes(q) ||
        (p.taglineEn && p.taglineEn.toLowerCase().includes(q)) ||
        p.defaultModel.toLowerCase().includes(q)
    );
  }, [galleryQuery]);

  const activeCategoryItems = useMemo(() => {
    if (galleryCategory === "popular") {
      return POPULAR_PRESET_IDS.map((id) => PROVIDER_CATALOG.find((p) => p.id === id)).filter(
        (p): p is ProviderPresetTemplate => Boolean(p)
      );
    }
    if (galleryCategory === "all") return PROVIDER_CATALOG;
    return PROVIDER_CATALOG.filter((p) => p.category === galleryCategory);
  }, [galleryCategory]);

  const allByCategory = useMemo(
    () =>
      (["official", "coding_plan", "relay", "local"] as ProviderCategory[]).map((cat) => ({
        category: cat,
        items: PROVIDER_CATALOG.filter((p) => p.category === cat),
      })),
    []
  );

  const modelListSet = useMemo(() => new Set(modelList), [modelList]);

  const upstreamFamilies = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of fetchedModels) {
      const fam = classifyModelFamily(m);
      counts.set(fam, (counts.get(fam) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => {
      if (a[0] === "Other") return 1;
      if (b[0] === "Other") return -1;
      return b[1] - a[1];
    });
  }, [fetchedModels]);

  const filteredUpstreamModels = useMemo(() => {
    const q = modelFilter.trim().toLowerCase();
    return fetchedModels.filter((m) => {
      if (modelFamilyFilter !== "all" && classifyModelFamily(m) !== modelFamilyFilter) {
        return false;
      }
      if (modelSelectionView === "selected" && !modelListSet.has(m)) return false;
      if (modelSelectionView === "unselected" && modelListSet.has(m)) return false;
      if (q && !m.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [fetchedModels, modelFamilyFilter, modelFilter, modelListSet, modelSelectionView]);

  const activeImportSource =
    importSources.find((s) => s.id === importTab) ?? importSources[0] ?? null;

  const renderPresetCard = (preset: ProviderPresetTemplate) => {
    const already = existingDomains.has(preset.domain.toLowerCase());
    return (
      <button
        key={preset.id}
        type="button"
        onClick={() => applyPreset(preset)}
        className="rounded-[var(--radius-sm)] border px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-3 min-w-0"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-subtle)",
        }}
      >
        <span
          className="w-8 h-8 rounded-[var(--radius-sm)] text-caption font-mono-code font-semibold flex items-center justify-center shrink-0"
          style={{
            backgroundColor: "var(--bg-inset)",
            color: "var(--text-secondary)",
          }}
        >
          {preset.badge}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center justify-between gap-1.5">
            <span className="text-footnote font-semibold text-[var(--text-primary)] truncate">
              {tr(preset.name, preset.nameEn ?? preset.name)}
            </span>
            {already && (
              <Check className="w-3.5 h-3.5 text-[var(--status-ok)] shrink-0" aria-label={tr("已添加", "Added")} />
            )}
          </div>
          <div className="text-micro font-mono-code text-[var(--text-muted)] truncate mt-0.5">
            {preset.domain}
          </div>
        </div>
      </button>
    );
  };

  return (
    <div className="flex-1 flex min-h-0 overflow-hidden">
      {/* Left Rail: Added API Providers + Collapsed CLI Subscription Drawer */}
      <div
        className="w-[244px] shrink-0 border-r flex flex-col min-h-0"
        style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
      >
        <div
          className="px-3 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
          style={{ borderColor: "var(--border-subtle)" }}
        >
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="text-caption font-medium text-[var(--text-muted)]">{tr("API 线路", "API Providers")}</span>
            {providers.length > 0 && (
              <span className="text-micro font-mono-code text-[var(--text-muted)] tabular-nums">
                {providers.length}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              setRightView("gallery");
              setEditingId(null);
              setTestResult(null);
            }}
            className="px-2 py-1 rounded-[var(--radius-xs)] text-caption font-medium border transition-colors cursor-pointer flex items-center gap-1 hover:bg-[var(--bg-hover)]"
            style={
              rightView === "gallery"
                ? {
                    backgroundColor: "var(--bg-elevated)",
                    borderColor: "var(--border-default)",
                    color: "var(--text-primary)",
                  }
                : {
                    backgroundColor: "transparent",
                    borderColor: "var(--border-subtle)",
                    color: "var(--text-secondary)",
                  }
            }
          >
            <Plus className="w-3 h-3" />
            <span>{tr("添加", "Add")}</span>
          </button>
        </div>

        {providers.length > 5 && (
          <div className="px-2.5 pt-2 shrink-0">
            <div className="relative">
              <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={listQuery}
                onChange={(e) => setListQuery(e.target.value)}
                placeholder={tr("筛选已添加…", "Filter providers…")}
                className="rw-input w-full pl-7 py-1 text-caption"
              />
            </div>
          </div>
        )}

        <div className="flex-1 overflow-y-auto rw-scroll p-2 space-y-1 min-h-0">
          {filteredProviders.length === 0 ? (
            <div className="py-10 px-4 text-center space-y-1.5">
              <div className="text-footnote font-medium text-[var(--text-secondary)]">
                {providers.length === 0 ? tr("暂无 API 线路", "No API providers") : tr("无匹配项", "No matches")}
              </div>
              <div className="text-caption text-[var(--text-muted)] leading-relaxed">
                {providers.length === 0
                  ? tr("从右侧选择预设或自定义接口添加", "Pick a preset or custom endpoint on the right")
                  : tr("尝试更换搜索关键词", "Try a different search query")}
              </div>
            </div>
          ) : (
            filteredProviders.map((p) => {
              const selected = rightView === "editor" && editingId === p.id;
              const isDefault = gatewayStatus?.activeProviderId === p.id;
              const isLocal = isLocalProviderUrl(p.baseUrl);
              const missingKey = !isLocal && !p.hasApiKey;
              const ready = p.enabled && !missingKey;
              const health = healthMap[p.id];
              const hBadge = healthBadgeMeta(health, tr);
              const domain = extractDomainLabel(p.baseUrl);
              const dotColor = hBadge
                ? hBadge.color
                : !p.enabled
                  ? "var(--text-faint)"
                  : ready
                    ? "var(--status-ok)"
                    : "var(--status-warn)";

              return (
                <div
                  key={p.id}
                  onClick={() => loadProviderIntoForm(p)}
                  className="px-2.5 py-2 rounded-[var(--radius-sm)] border transition-colors cursor-pointer hover:bg-[var(--bg-hover)]"
                  style={{
                    backgroundColor: selected ? "var(--bg-elevated)" : "transparent",
                    borderColor: selected ? "var(--border-default)" : "transparent",
                    opacity: p.enabled ? 1 : 0.65,
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span
                        className="w-1.5 h-1.5 rounded-full shrink-0"
                        style={{ backgroundColor: dotColor }}
                      />
                      <span
                        className={`text-footnote text-[var(--text-primary)] truncate ${
                          selected ? "font-semibold" : "font-medium"
                        }`}
                      >
                        {p.name}
                      </span>
                      {isDefault && (
                        <span
                          className="px-1 rounded-[var(--radius-xs)] text-micro font-medium shrink-0"
                          style={{
                            backgroundColor: "var(--accent-primary-soft)",
                            color: "var(--accent-primary)",
                          }}
                        >
                          {tr("默认", "Default")}
                        </span>
                      )}
                    </div>
                    <div onClick={(e) => e.stopPropagation()} className="shrink-0">
                      <Switch
                        ariaLabel={tr(`启用 ${p.name}`, `Enable ${p.name}`)}
                        checked={p.enabled}
                        onChange={(v) => void handleToggleProviderEnabled(p, v)}
                      />
                    </div>
                  </div>

                  <div className="pl-3.5 mt-0.5 flex items-center justify-between gap-2 text-micro text-[var(--text-muted)]">
                    <span className="font-mono-code truncate">{domain}</span>
                    {hBadge ? (
                      <span
                        className="shrink-0 font-medium tabular-nums"
                        style={{ color: hBadge.color }}
                      >
                        {hBadge.label}
                      </span>
                    ) : missingKey ? (
                      <span className="shrink-0 font-medium" style={{ color: "var(--status-warn)" }}>
                        {tr("未填 Key", "No Key")}
                      </span>
                    ) : isLocal && !p.hasApiKey ? (
                      <span className="shrink-0">{tr("本地免密", "Local")}</span>
                    ) : (
                      <span className="shrink-0 font-mono-code tabular-nums">
                        {tr(`${p.models.length} 模型`, `${p.models.length} models`)}
                        {p.keyCount > 1 ? ` · ${p.keyCount} Key` : ""}
                      </span>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* Bottom Docked Collapsible Local CLI Subscriptions */}
        {installedCliEntries.length > 0 && (
          <div className="border-t shrink-0" style={{ borderColor: "var(--border-subtle)" }}>
            <button
              type="button"
              onClick={() => setCliDrawerOpen((v) => !v)}
              className="w-full px-3 py-2 flex items-center justify-between gap-2 text-caption text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] transition-colors cursor-pointer"
              aria-expanded={cliDrawerOpen}
            >
              <span className="flex items-center gap-1.5 min-w-0">
                <Terminal className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate font-medium">{tr("本机 CLI 订阅", "Local CLI Subscriptions")}</span>
                <span className="font-mono-code text-micro tabular-nums">
                  {installedCliEntries.length}
                </span>
              </span>
              {cliDrawerOpen ? (
                <ChevronDown className="w-3.5 h-3.5 shrink-0" />
              ) : (
                <ChevronRight className="w-3.5 h-3.5 shrink-0" />
              )}
            </button>

            {cliDrawerOpen && (
              <div className="max-h-[180px] overflow-y-auto rw-scroll px-2 pb-2 space-y-0.5">
                {installedCliEntries.map((entry) => {
                  const isSel = rightView === "cli" && selectedCliId === entry.id;
                  return (
                    <button
                      key={entry.id}
                      type="button"
                      onClick={() => {
                        setSelectedCliId(entry.id);
                        setEditingId(null);
                        setRightView("cli");
                      }}
                      className="w-full text-left rounded-[var(--radius-sm)] px-2.5 py-1.5 transition-colors cursor-pointer flex items-center justify-between gap-2 hover:bg-[var(--bg-hover)]"
                      style={{
                        backgroundColor: isSel ? "var(--bg-elevated)" : "transparent",
                      }}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <span
                          className="w-[5px] h-[5px] rounded-full shrink-0"
                          style={{ backgroundColor: "var(--status-ok)" }}
                        />
                        <span
                          className={`text-caption text-[var(--text-primary)] truncate ${
                            isSel ? "font-semibold" : "font-normal"
                          }`}
                        >
                          {entry.name}
                        </span>
                      </span>
                      <span className="text-micro font-mono-code text-[var(--text-muted)] shrink-0 uppercase">
                        {entry.kind}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Right Panel: Gallery / Import / Editor / CLI */}
      <div
        className="flex-1 overflow-y-auto rw-scroll px-6 py-5 min-h-0"
        style={{ backgroundColor: "var(--bg-elevated)" }}
      >
        {rightView === "gallery" && (
          <div className="space-y-4">
            {/* Header + Search */}
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="min-w-0">
                <h2 className="text-body font-semibold text-[var(--text-primary)] m-0">
                  {tr("添加供应商", "Add Provider")}
                </h2>
                <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
                  {tr("选择预设自动填充地址与协议，或接入任意兼容接口", "Choose a preset or configure any compatible endpoint")}
                </p>
              </div>
              <div className="relative shrink-0">
                <Search className="w-3.5 h-3.5 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="text"
                  value={galleryQuery}
                  onChange={(e) => setGalleryQuery(e.target.value)}
                  placeholder={tr("搜索供应商、域名或模型…", "Search provider, domain, or model…")}
                  className="rw-input pl-8 pr-7 py-1.5 text-footnote w-[220px]"
                />
                {galleryQuery && (
                  <button
                    type="button"
                    onClick={() => setGalleryQuery("")}
                    aria-label={tr("清空搜索", "Clear search")}
                    className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                )}
              </div>
            </div>

            {!galleryQuery.trim() && (
              <>
                {/* Top Quick-Actions Strip: Custom Interface First, Local Import Second */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => openCustomEditor()}
                    className="rounded-[var(--radius-sm)] border border-dashed px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-3 min-w-0"
                    style={{
                      backgroundColor: "var(--bg-panel)",
                      borderColor: "var(--border-strong)",
                    }}
                  >
                    <span
                      className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: "var(--accent-primary-soft)",
                        color: "var(--accent-primary)",
                      }}
                    >
                      <Plus className="w-4 h-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-footnote font-semibold text-[var(--text-primary)]">
                        {tr("自定义接口", "Custom Endpoint")}
                      </div>
                      <div className="text-micro text-[var(--text-muted)] truncate mt-0.5">
                        {tr("接入任意 OpenAI / Anthropic / Gemini 兼容地址", "Connect any OpenAI / Anthropic / Gemini compatible URL")}
                      </div>
                    </div>
                  </button>

                  <button
                    type="button"
                    onClick={() => void openImportView()}
                    className="rounded-[var(--radius-sm)] border px-3 py-2.5 text-left transition-colors hover:bg-[var(--bg-hover)] cursor-pointer flex items-center gap-3 min-w-0"
                    style={{
                      backgroundColor: "var(--bg-panel)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <span
                      className="w-8 h-8 rounded-[var(--radius-sm)] flex items-center justify-center shrink-0"
                      style={{
                        backgroundColor: "var(--bg-inset)",
                        color: "var(--text-secondary)",
                      }}
                    >
                      <Download className="w-4 h-4" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-footnote font-semibold text-[var(--text-primary)]">
                        {tr("从本机应用导入", "Import from Local Apps")}
                      </div>
                      <div className="text-micro text-[var(--text-muted)] truncate mt-0.5">
                        {tr("读取 Claude Code / Codex / OpenCode 或环境变量", "Read Claude Code / Codex / OpenCode or env vars")}
                      </div>
                    </div>
                  </button>
                </div>

                {/* Category Filter Tabs */}
                <div
                  role="tablist"
                  aria-label={tr("供应商分类", "Provider categories")}
                  className="rw-scroll-x flex items-center gap-1 border-b pb-2"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  {GALLERY_FILTER_TABS.map((tab) => {
                    const active = galleryCategory === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setGalleryCategory(tab.id)}
                        className="relative flex-none px-2.5 py-1 rounded-[var(--radius-xs)] border text-caption font-medium transition-colors cursor-pointer flex items-center gap-1.5 whitespace-nowrap"
                        style={
                          active
                            ? {
                                backgroundColor: "var(--bg-panel)",
                                borderColor: "var(--border-default)",
                                color: "var(--text-primary)",
                              }
                            : {
                                backgroundColor: "transparent",
                                borderColor: "transparent",
                                color: "var(--text-muted)",
                              }
                        }
                      >
                        <span>{tr(tab.label, tab.labelEn)}</span>
                        {tab.id !== "popular" && (
                          <span className="text-micro font-mono-code text-[var(--text-muted)] tabular-nums">
                            {categoryCounts[tab.id]}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </>
            )}

            {/* Preset Cards or Search Results */}
            {galleryQuery.trim() ? (
              <div className="space-y-3">
                <div className="text-caption text-[var(--text-muted)] font-medium">
                  {tr(`搜索结果（${searchResults.length}）`, `Search results (${searchResults.length})`)}
                </div>
                {searchResults.length === 0 ? (
                  <div
                    className="rounded-[var(--radius-md)] border border-dashed p-8 text-center space-y-3"
                    style={{
                      backgroundColor: "var(--bg-panel)",
                      borderColor: "var(--border-default)",
                    }}
                  >
                    <div className="text-footnote text-[var(--text-muted)]">
                      {tr(`未找到匹配「${galleryQuery.trim()}」的预设供应商`, `No preset matching "${galleryQuery.trim()}"`)}
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        const q = galleryQuery.trim();
                        if (/^https?:\/\//i.test(q)) openCustomEditor({ baseUrl: q });
                        else openCustomEditor({ name: q });
                      }}
                      className="rw-btn"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{tr("使用「自定义接口」添加", "Add with Custom Endpoint")}</span>
                    </button>
                  </div>
                ) : (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    {searchResults.map(renderPresetCard)}
                  </div>
                )}
              </div>
            ) : galleryCategory === "all" ? (
              <div className="space-y-4">
                {allByCategory.map(({ category, items }) => (
                  <section key={category} className="space-y-2">
                    <h3 className="text-caption font-semibold text-[var(--text-muted)] m-0">
                      {tr(CATEGORY_LABELS[category].title, CATEGORY_LABELS[category].titleEn)}
                    </h3>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                      {items.map(renderPresetCard)}
                    </div>
                  </section>
                ))}
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {activeCategoryItems.map(renderPresetCard)}
              </div>
            )}
          </div>
        )}

        {rightView === "import" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h2 className="text-body font-semibold text-[var(--text-primary)] m-0">
                  {tr("从本机其他应用导入", "Import from Local Apps")}
                </h2>
                <p className="text-footnote text-[var(--text-muted)] mt-0.5 mb-0">
                  {tr(
                    "只读读取本地配置，不会修改原应用文件；密钥在 Rust 后端直接导入，界面全程脱敏。",
                    "Read-only scan that leaves source files untouched; API keys are imported directly in Rust and masked in the UI."
                  )}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void openImportView()}
                className="rw-btn text-footnote py-1 px-2.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${importLoading ? "animate-spin" : ""}`} />
                {tr("重新扫描", "Rescan")}
              </button>
            </div>

            {!isTauri ? (
              <div
                className="rounded-[var(--radius-md)] border p-6 text-center text-footnote text-[var(--text-muted)]"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                {tr("浏览器预览模式无法读取本机配置文件，请在 Tauri 桌面端中使用一键导入。", "Local config scanning requires the Tauri desktop app.")}
              </div>
            ) : importLoading ? (
              <div className="py-10 flex items-center justify-center gap-2 text-footnote text-[var(--text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin" />
                {tr("正在扫描 Claude Code / Codex / OpenCode / 系统环境变量…", "Scanning Claude Code / Codex / OpenCode / env vars…")}
              </div>
            ) : (
              <>
                <div className="flex items-center gap-1.5 flex-wrap" role="tablist">
                  {importSources.map((src) => {
                    const active = src.id === activeImportSource?.id;
                    return (
                      <button
                        key={src.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        onClick={() => setImportTab(src.id)}
                        className="px-3 py-1.5 rounded-[var(--radius-sm)] border text-footnote flex items-center gap-1.5 cursor-pointer transition-colors"
                        style={
                          active
                            ? {
                                backgroundColor: "var(--bg-selected)",
                                borderColor: "var(--border-strong)",
                                color: "var(--text-primary)",
                                fontWeight: 600,
                              }
                            : {
                                backgroundColor: "var(--bg-panel)",
                                borderColor: "var(--border-subtle)",
                                color: src.found ? "var(--text-secondary)" : "var(--text-muted)",
                              }
                        }
                      >
                        <span>{src.name}</span>
                        <span className="font-mono-code text-micro text-[var(--text-muted)]">
                          {src.found ? src.items.length : "–"}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {activeImportSource && (
                  <div
                    className="rounded-[var(--radius-md)] border p-3.5 space-y-3"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center justify-between gap-2 text-caption text-[var(--text-muted)]">
                      <span className="font-mono-code truncate">{activeImportSource.path}</span>
                      {!activeImportSource.found && <span className="shrink-0">{tr("本机未检测到", "Not found")}</span>}
                    </div>

                    {activeImportSource.items.length === 0 ? (
                      <div className="py-6 text-center text-footnote text-[var(--text-muted)]">
                        {activeImportSource.found
                          ? tr(
                              "该配置文件中未发现可导入的外部 API Key（已自动跳过 RiffWave 本地网关地址）。",
                              "No importable external API keys found (RiffWave local gateway URLs are automatically skipped)."
                            )
                          : tr("未在默认路径找到该应用的配置。", "Configuration not found at default path.")}
                      </div>
                    ) : (
                      <div className="space-y-2">
                        {activeImportSource.items.map((it) => {
                          const checked = importSelected.has(it.refId);
                          return (
                            <label
                              key={it.refId}
                              className="rounded-[var(--radius-sm)] border p-3 flex items-start gap-2.5 cursor-pointer transition-colors hover:bg-[var(--bg-hover)]"
                              style={{
                                backgroundColor: checked ? "var(--bg-selected)" : "var(--bg-elevated)",
                                borderColor: checked ? "var(--accent-primary)" : "var(--border-subtle)",
                              }}
                            >
                              <input
                                type="checkbox"
                                className="mt-0.5"
                                checked={checked}
                                onChange={() => {
                                  setImportSelected((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(it.refId)) next.delete(it.refId);
                                    else next.add(it.refId);
                                    return next;
                                  });
                                }}
                              />
                              <div className="min-w-0 flex-1 space-y-1">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="text-body-sm font-semibold text-[var(--text-primary)]">
                                    {it.name}
                                  </span>
                                  {it.alreadyExists && (
                                    <span
                                      className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro shrink-0"
                                      style={{
                                        backgroundColor: "var(--status-warn-soft)",
                                        color: "var(--status-warn)",
                                      }}
                                    >
                                      {tr(`已有 ${it.existingName}`, `Exists: ${it.existingName}`)}
                                    </span>
                                  )}
                                </div>
                                <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                                  {extractDomainLabel(it.baseUrl)} · {it.apiKeyMasked} · {it.defaultModel}
                                </div>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between pt-2">
                  <span className="text-footnote text-[var(--text-muted)]">
                    {tr(`已勾选 ${importSelected.size} 项`, `${importSelected.size} selected`)}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setRightView("gallery")}
                      className="rw-btn rw-btn-ghost"
                    >
                      {tr("取消", "Cancel")}
                    </button>
                    <button
                      type="button"
                      disabled={importSelected.size === 0 || importing}
                      onClick={() => void handleApplyImports()}
                      className="rw-btn rw-btn-primary px-4"
                    >
                      {importing ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Download className="w-3.5 h-3.5" />
                      )}
                      <span>{importing ? tr("导入中…", "Importing…") : tr(`导入所选 (${importSelected.size})`, `Import (${importSelected.size})`)}</span>
                    </button>
                  </div>
                </div>
              </>
            )}
          </div>
        )}

        {rightView === "cli" && selectedCliEntry && (
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <div className="flex items-center gap-3 min-w-0">
                <div
                  className="w-10 h-10 rounded-[var(--radius-md)] border flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: "var(--bg-panel)",
                    borderColor: "var(--border-default)",
                  }}
                >
                  <Terminal className="w-5 h-5 text-[var(--accent-primary)]" />
                </div>
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <h2 className="text-body font-semibold text-[var(--text-primary)] m-0 truncate">
                      {selectedCliEntry.name}
                    </h2>
                    <span
                      className="px-1.5 py-0.5 rounded-[var(--radius-xs)] text-micro font-medium"
                      style={{
                        backgroundColor: "var(--status-ok-soft)",
                        color: "var(--status-ok)",
                      }}
                    >
                      {tr("官方 CLI 驱动 · 合规免 Key", "Official CLI · Keyless")}
                    </span>
                  </div>
                  <div className="text-caption font-mono-code text-[var(--text-muted)] truncate">
                    {selectedCliEntry.command}
                    {selectedCliEntry.version ? ` · v${selectedCliEntry.version}` : ""}
                  </div>
                </div>
              </div>

              <button
                type="button"
                onClick={() => handleUseCliSubscription(selectedCliEntry)}
                className="rw-btn rw-btn-primary px-4"
              >
                <Zap className="w-3.5 h-3.5" />
                <span>{tr("在 AI Studio 中使用", "Use in AI Studio")}</span>
              </button>
            </div>

            <div
              className="rounded-[var(--radius-md)] border p-4 space-y-2.5 text-footnote text-[var(--text-secondary)]"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-2 font-semibold text-[var(--text-primary)]">
                <ShieldCheck className="w-4 h-4 text-[var(--status-ok)]" />
                <span>{tr("为什么这种方式更安全？", "Why is this safer?")}</span>
              </div>
              <p className="m-0 leading-relaxed text-[var(--text-muted)]">
                {tr(
                  `RiffWave 直接通过官方 ${selectedCliEntry.kind === "acp" ? "ACP (JSON-RPC stdio)" : "CLI 子进程"} 协议调用你本机已登录的客户端，不读取私有令牌、不伪造客户端请求头，完全保留官方登录态与风控合规性。`,
                  `RiffWave invokes your signed-in local client directly over the official ${selectedCliEntry.kind === "acp" ? "ACP (JSON-RPC stdio)" : "CLI subprocess"} protocol without reading private tokens or spoofing headers.`
                )}
              </p>
              {selectedCliEntry.path && (
                <div className="pt-1 text-caption font-mono-code text-[var(--text-muted)] truncate">
                  {tr("可执行路径：", "Executable: ")}{selectedCliEntry.path}
                </div>
              )}
            </div>

            {selectedCliEntry.kind === "acp" && (
              <div
                className="rounded-[var(--radius-md)] border p-4 flex items-center justify-between gap-3"
                style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
              >
                <div>
                  <div className="text-footnote font-semibold text-[var(--text-primary)]">
                    {tr("ACP 模型与模式探测", "ACP Model & Mode Probe")}
                  </div>
                  <div className="text-caption text-[var(--text-muted)]">
                    {selectedCliEntry.modelCount
                      ? tr(`已探测到 ${selectedCliEntry.modelCount} 个可用模型`, `Detected ${selectedCliEntry.modelCount} models`)
                      : tr("尚未探测可用模型列表，点击右侧探测", "Model list not probed yet")}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={selectedCliEntry.probing}
                  onClick={() => void probeAcpAgent(selectedCliEntry.id)}
                  className="rw-btn"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${selectedCliEntry.probing ? "animate-spin" : ""}`} />
                  <span>{selectedCliEntry.probing ? tr("探测中…", "Probing…") : tr("探测模型", "Probe Models")}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {rightView === "editor" && (
          <form onSubmit={(e) => void handleSaveProvider(e)} className="space-y-4">
            {/* Live Per-Key Health & Circuit Breaker Strip */}
            {editingId && healthMap[editingId] && healthMap[editingId].keys.some((k) => k.state !== "healthy") && (
              <div
                className="rounded-[var(--radius-sm)] border p-3 space-y-2"
                style={{
                  backgroundColor:
                    healthMap[editingId].state === "auth_failed"
                      ? "var(--status-err-soft)"
                      : "var(--status-warn-soft)",
                  borderColor:
                    healthMap[editingId].state === "auth_failed"
                      ? "var(--status-err)"
                      : "var(--status-warn)",
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-footnote font-semibold text-[var(--text-primary)]">
                    <ShieldAlert className="w-4 h-4 text-[var(--status-warn)] shrink-0" />
                    <span>{tr("RiffWave 智能护盾 · 检测到异常密钥槽位", "RiffWave Smart Shield · Unhealthy Key Slot")}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleResetHealth(editingId)}
                    className="rw-btn py-0.5 px-2 text-caption"
                  >
                    <RotateCcw className="w-3 h-3" />
                    <span>{tr("重置熔断状态", "Reset Circuit")}</span>
                  </button>
                </div>
                <div className="space-y-1">
                  {healthMap[editingId].keys.map((k) => (
                    <div
                      key={k.slotIndex}
                      className="text-caption font-mono-code flex items-center justify-between gap-2 text-[var(--text-secondary)]"
                    >
                      <span>
                        Key #{k.slotIndex + 1} · {k.keyMasked}
                      </span>
                      <span>
                        {k.state === "healthy"
                          ? tr("健康", "Healthy")
                          : k.state === "auth_failed"
                            ? tr("密钥失效（已暂停优先调用）", "Auth failed (deprioritized)")
                            : k.state === "quota_exhausted"
                              ? tr(`额度不足（${k.cooldownRemainingSecs}s）`, `Quota exhausted (${k.cooldownRemainingSecs}s)`)
                              : tr(`限流冷却（${k.cooldownRemainingSecs}s）`, `Rate-limit cooldown (${k.cooldownRemainingSecs}s)`)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2.5 min-w-0">
                {!editingId && (
                  <button
                    type="button"
                    onClick={() => setRightView("gallery")}
                    className="rw-btn rw-btn-ghost px-2 py-1 text-caption shrink-0"
                    aria-label={tr("返回添加供应商", "Back to Add Provider")}
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>{tr("返回", "Back")}</span>
                  </button>
                )}
                <span
                  className="w-8 h-8 rounded-[var(--radius-sm)] text-caption font-mono-code font-semibold flex items-center justify-center shrink-0"
                  style={{
                    backgroundColor: "var(--bg-inset)",
                    color: "var(--text-secondary)",
                  }}
                >
                  {badgeForProvider(name || "AI", baseUrl)}
                </span>
                <div className="min-w-0">
                  <h2 className="text-body font-semibold text-[var(--text-primary)] m-0 truncate">
                    {editingId
                      ? name || tr("编辑供应商", "Edit Provider")
                      : name
                        ? tr(`添加 ${name}`, `Add ${name}`)
                        : tr("新建自定义供应商", "New Custom Provider")}
                  </h2>
                  <div className="text-micro font-mono-code text-[var(--text-muted)] truncate">
                    {baseUrl ? extractDomainLabel(baseUrl) : tr("未填地址", "No URL")}
                  </div>
                </div>
              </div>

              <div className="flex items-center gap-2.5">
                <label className="flex items-center gap-2 text-footnote text-[var(--text-secondary)] cursor-pointer select-none">
                  <span>{tr("启用", "Enabled")}</span>
                  <Switch ariaLabel={tr("启用该供应商", "Enable this provider")} checked={enabled} onChange={setEnabled} />
                </label>
              </div>
            </div>

            {/* Primary Fields */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block space-y-1">
                <span className="text-footnote font-medium text-[var(--text-secondary)]">{tr("显示名称 *", "Display Name *")}</span>
                <input
                  type="text"
                  required
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={tr("例如：DeepSeek 主线路", "e.g., DeepSeek Primary")}
                  className="rw-input w-full"
                />
              </label>
              <label className="block space-y-1">
                <span className="text-footnote font-medium text-[var(--text-secondary)]">{tr("上游协议 *", "Protocol *")}</span>
                <select
                  value={protocol}
                  onChange={(e) => setProtocol(e.target.value as ProviderProtocol)}
                  className="rw-input w-full"
                >
                  {(Object.keys(PROTOCOL_LABELS) as ProviderProtocol[]).map((key) => (
                    <option key={key} value={key}>
                      {PROTOCOL_LABELS[key]}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="space-y-1">
              <span className="text-footnote font-medium text-[var(--text-secondary)] flex items-center gap-1.5">
                <KeyRound className="w-3.5 h-3.5 text-[var(--accent-primary)]" />
                {tr("主 API Key", "Primary API Key")}{" "}
                {editingId
                  ? tr("（留空保留已存密钥）", "(leave blank to keep existing)")
                  : isLocalProviderUrl(baseUrl)
                    ? tr("（本机服务可留空）", "(optional for local)")
                    : "*"}
              </span>
              <div className="relative flex items-center">
                <input
                  ref={apiKeyInputRef}
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={editingId ? tr("已脱敏保存；输入新密钥即可覆盖", "Saved securely; enter new key to replace") : "sk-..."}
                  className="rw-input w-full pr-9 font-mono-code text-footnote"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  className="absolute right-2.5 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                  aria-label={showKey ? tr("隐藏密钥", "Hide key") : tr("显示密钥", "Show key")}
                >
                  {showKey ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <label className="block space-y-1">
              <span className="text-footnote font-medium text-[var(--text-secondary)]">Base URL *</span>
              <input
                type="text"
                required
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="rw-input w-full font-mono-code text-footnote"
              />
            </label>

            {/* Interactive Model Selection Section */}
            <div
              className="rounded-[var(--radius-md)] border p-3.5 space-y-3"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="space-y-0.5">
                  <div className="text-footnote font-semibold text-[var(--text-primary)]">
                    {tr(`已启用模型（${modelList.length} 个）`, `Enabled Models (${modelList.length})`)}
                  </div>
                  <div className="text-micro text-[var(--text-muted)]">
                    {tr("点击星标设为默认模型，点击 × 移除；可拉取上游目录批量勾选", "Star to set default, × to remove, or fetch upstream catalog to batch-select")}
                  </div>
                </div>
                <div className="flex items-center gap-1.5">
                  {modelList.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setModelList([]);
                        setDefaultModel("");
                      }}
                      className="rw-btn rw-btn-ghost text-caption py-1 px-2 text-[var(--text-muted)]"
                      title={tr("清空所有已启用模型", "Clear all enabled models")}
                    >
                      {tr("清空", "Clear")}
                    </button>
                  )}
                  {fetchedModels.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setUpstreamPickerOpen((v) => !v)}
                      className="rw-btn text-caption py-1 px-2"
                    >
                      {upstreamPickerOpen ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                      <span>
                        {upstreamPickerOpen
                          ? tr(`收起目录 (${fetchedModels.length})`, `Hide Catalog (${fetchedModels.length})`)
                          : tr(`展开上游目录 (${fetchedModels.length})`, `Browse Catalog (${fetchedModels.length})`)}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={fetchingModels || !baseUrl.trim()}
                    onClick={() => void handleFetchModels()}
                    className="rw-btn text-caption py-1 px-2.5"
                  >
                    {fetchingModels ? (
                      <Loader2 className="w-3 h-3 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3 h-3 text-[var(--accent-primary)]" />
                    )}
                    <span>{fetchingModels ? tr("拉取中…", "Fetching…") : tr("拉取上游模型", "Fetch Models")}</span>
                  </button>
                </div>
              </div>

              {fetchModelsError && (
                <div
                  role="alert"
                  className="rounded-[var(--radius-xs)] border px-2.5 py-2 text-caption flex items-start justify-between gap-2"
                  style={{
                    backgroundColor: "var(--status-err-soft)",
                    borderColor: "var(--status-err)",
                    color: "var(--status-err)",
                  }}
                >
                  <span className="break-words leading-relaxed min-w-0 flex-1">
                    {fetchModelsError}
                  </span>
                  <button
                    type="button"
                    onClick={() => setFetchModelsError(null)}
                    className="shrink-0 p-0.5 rounded hover:opacity-80 cursor-pointer"
                    aria-label={tr("关闭拉取错误提示", "Dismiss fetch error")}
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              )}

              {/* Layer 1: Currently Enabled Models */}
              {modelList.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 max-h-[124px] overflow-y-auto rw-scroll pr-0.5">
                  {modelList.map((mid) => {
                    const isDef = defaultModel === mid;
                    return (
                      <div
                        key={mid}
                        className="inline-flex items-center rounded-[var(--radius-xs)] border text-caption font-mono-code overflow-hidden"
                        style={
                          isDef
                            ? {
                                backgroundColor: "var(--accent-primary-soft)",
                                borderColor: "var(--accent-primary)",
                                color: "var(--text-primary)",
                              }
                            : {
                                backgroundColor: "var(--bg-elevated)",
                                borderColor: "var(--border-default)",
                                color: "var(--text-primary)",
                              }
                        }
                      >
                        <button
                          type="button"
                          onClick={() => setDefaultModel(mid)}
                          className="pl-1.5 pr-1 py-0.5 cursor-pointer hover:bg-[var(--bg-hover)] flex items-center"
                          title={isDef ? tr("当前默认模型", "Current default model") : tr("设为默认模型", "Set as default model")}
                        >
                          <Star
                            className={`w-2.5 h-2.5 ${
                              isDef
                                ? "fill-current text-[var(--accent-primary)]"
                                : "text-[var(--text-muted)]"
                            }`}
                          />
                        </button>
                        <span className="pr-1.5 py-0.5 select-all">{mid}</span>
                        <button
                          type="button"
                          onClick={() => toggleModelChip(mid)}
                          className="px-1 py-0.5 border-l text-[var(--text-muted)] hover:text-[var(--status-err)] hover:bg-[var(--status-err-soft)] cursor-pointer flex items-center"
                          style={{ borderColor: "var(--border-subtle)" }}
                          title={tr("移出已启用列表", "Remove from enabled models")}
                          aria-label={tr(`移除 ${mid}`, `Remove ${mid}`)}
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <div className="text-caption text-[var(--text-muted)] py-1">
                  {tr(
                    "尚未选择模型。点击右上角「拉取上游模型」勾选，或在下方手动添加模型 ID。",
                    "No models enabled yet. Click \"Fetch Models\" to browse upstream catalog, or add IDs below."
                  )}
                </div>
              )}

              {/* Layer 2: Structured Upstream Model Picker (checkbox list + family filter + batch select) */}
              {fetchedModels.length > 0 && upstreamPickerOpen && (
                <div
                  className="rounded-[var(--radius-sm)] border overflow-hidden"
                  style={{ backgroundColor: "var(--bg-elevated)", borderColor: "var(--border-default)" }}
                >
                  {/* Search + Status Filter + Batch Actions */}
                  <div
                    className="p-2 border-b space-y-2"
                    style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
                  >
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <div className="relative flex-1 min-w-[160px]">
                        <Search className="w-3 h-3 text-[var(--text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <input
                          type="text"
                          value={modelFilter}
                          onChange={(e) => setModelFilter(e.target.value)}
                          placeholder={tr(`搜索上游模型（共 ${fetchedModels.length} 个）…`, `Search ${fetchedModels.length} upstream models…`)}
                          className="rw-input w-full pl-7 pr-7 py-1 text-caption font-mono-code"
                        />
                        {modelFilter && (
                          <button
                            type="button"
                            onClick={() => setModelFilter("")}
                            className="absolute right-2 top-1/2 -translate-y-1/2 text-[var(--text-muted)] hover:text-[var(--text-primary)] cursor-pointer"
                            aria-label={tr("清空搜索", "Clear search")}
                          >
                            <X className="w-3 h-3" />
                          </button>
                        )}
                      </div>

                      <div
                        className="inline-flex items-center p-0.5 rounded-[var(--radius-xs)] border text-micro"
                        style={{ backgroundColor: "var(--bg-inset)", borderColor: "var(--border-subtle)" }}
                      >
                        {(
                          [
                            ["all", tr("全部", "All")],
                            ["unselected", tr("未选", "Unselected")],
                            ["selected", tr("已选", "Selected")],
                          ] as const
                        ).map(([k, label]) => (
                          <button
                            key={k}
                            type="button"
                            onClick={() => setModelSelectionView(k)}
                            className="px-1.5 py-0.5 rounded-[var(--radius-xs)] cursor-pointer"
                            style={{
                              backgroundColor: modelSelectionView === k ? "var(--bg-selected)" : "transparent",
                              color: modelSelectionView === k ? "var(--text-primary)" : "var(--text-muted)",
                              fontWeight: modelSelectionView === k ? 600 : 400,
                            }}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Family Quick Filter Pills */}
                    {upstreamFamilies.length > 1 && (
                      <div className="flex items-center gap-1 overflow-x-auto rw-scroll-x pb-0.5">
                        <button
                          type="button"
                          onClick={() => setModelFamilyFilter("all")}
                          className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro border shrink-0 cursor-pointer"
                          style={
                            modelFamilyFilter === "all"
                              ? {
                                  backgroundColor: "var(--bg-selected)",
                                  borderColor: "var(--border-default)",
                                  color: "var(--text-primary)",
                                  fontWeight: 600,
                                }
                              : {
                                  backgroundColor: "transparent",
                                  borderColor: "var(--border-subtle)",
                                  color: "var(--text-muted)",
                                }
                          }
                        >
                          {tr("全部系列", "All")} ({fetchedModels.length})
                        </button>
                        {upstreamFamilies.map(([fam, count]) => {
                          const active = modelFamilyFilter === fam;
                          return (
                            <button
                              key={fam}
                              type="button"
                              onClick={() => setModelFamilyFilter(active ? "all" : fam)}
                              className="px-2 py-0.5 rounded-[var(--radius-xs)] text-micro border shrink-0 cursor-pointer font-mono-code"
                              style={
                                active
                                  ? {
                                      backgroundColor: "var(--accent-primary-soft)",
                                      borderColor: "var(--accent-primary)",
                                      color: "var(--accent-primary)",
                                      fontWeight: 600,
                                    }
                                  : {
                                      backgroundColor: "transparent",
                                      borderColor: "var(--border-subtle)",
                                      color: "var(--text-secondary)",
                                    }
                              }
                            >
                              {fam === "Other" ? tr("其他", "Other") : fam} {count}
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Batch Selection Bar */}
                    <div className="flex items-center justify-between gap-2 text-micro text-[var(--text-muted)]">
                      <span className="font-mono-code tabular-nums">
                        {tr(
                          `当前匹配 ${filteredUpstreamModels.length} 个 · 其中已选 ${filteredUpstreamModels.filter((m) => modelListSet.has(m)).length} 个`,
                          `Showing ${filteredUpstreamModels.length} · ${filteredUpstreamModels.filter((m) => modelListSet.has(m)).length} selected`
                        )}
                      </span>
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={filteredUpstreamModels.length === 0}
                          onClick={() => selectAllFilteredUpstream(filteredUpstreamModels)}
                          className="text-[var(--accent-primary)] hover:underline cursor-pointer disabled:opacity-40"
                        >
                          {tr("全选当前", "Select Shown")}
                        </button>
                        <button
                          type="button"
                          disabled={filteredUpstreamModels.length === 0}
                          onClick={() => unselectAllFilteredUpstream(filteredUpstreamModels)}
                          className="text-[var(--text-secondary)] hover:underline cursor-pointer disabled:opacity-40"
                        >
                          {tr("取消当前", "Unselect Shown")}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* Checkbox Model List */}
                  <div className="max-h-[240px] overflow-y-auto rw-scroll p-1.5 grid grid-cols-1 sm:grid-cols-2 gap-1">
                    {filteredUpstreamModels.length === 0 ? (
                      <div className="col-span-full py-5 text-center space-y-1.5">
                        <div className="text-caption text-[var(--text-muted)]">
                          {tr("没有匹配的上游模型", "No matching upstream models")}
                        </div>
                        {modelFilter.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              addCustomModel(modelFilter.trim());
                              setModelFilter("");
                            }}
                            className="rw-btn text-micro py-0.5 px-2"
                          >
                            <Plus className="w-3 h-3" />
                            {tr(`手动添加 "${modelFilter.trim()}"`, `Add "${modelFilter.trim()}" manually`)}
                          </button>
                        )}
                      </div>
                    ) : (
                      filteredUpstreamModels.map((mid) => {
                        const checked = modelListSet.has(mid);
                        const isDef = defaultModel === mid;
                        return (
                          <div
                            key={mid}
                            onClick={() => toggleModelChip(mid)}
                            className="group flex items-center justify-between gap-1.5 px-2 py-1.5 rounded-[var(--radius-xs)] border cursor-pointer transition-colors"
                            style={
                              checked
                                ? {
                                    backgroundColor: isDef
                                      ? "var(--accent-primary-soft)"
                                      : "var(--bg-selected)",
                                    borderColor: isDef
                                      ? "var(--accent-primary)"
                                      : "var(--border-default)",
                                  }
                                : {
                                    backgroundColor: "transparent",
                                    borderColor: "transparent",
                                  }
                            }
                          >
                            <div className="flex items-center gap-2 min-w-0 flex-1">
                              <span
                                className="w-3.5 h-3.5 rounded-[3px] border flex items-center justify-center shrink-0 transition-colors"
                                style={
                                  checked
                                    ? {
                                        backgroundColor: "var(--accent-primary)",
                                        borderColor: "var(--accent-primary)",
                                        color: "#ffffff",
                                      }
                                    : {
                                        backgroundColor: "var(--bg-panel)",
                                        borderColor: "var(--border-strong)",
                                      }
                                }
                              >
                                {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                              </span>
                              <span
                                className="text-caption font-mono-code truncate"
                                style={{
                                  color: checked ? "var(--text-primary)" : "var(--text-secondary)",
                                  fontWeight: checked ? 500 : 400,
                                }}
                                title={mid}
                              >
                                {mid}
                              </span>
                            </div>
                            {checked && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDefaultModel(mid);
                                }}
                                className="p-0.5 rounded hover:bg-[var(--bg-hover)] cursor-pointer shrink-0"
                                title={isDef ? tr("当前默认模型", "Current default model") : tr("设为默认模型", "Set as default model")}
                              >
                                <Star
                                  className={`w-3 h-3 ${
                                    isDef
                                      ? "fill-current text-[var(--accent-primary)]"
                                      : "text-[var(--text-muted)] opacity-60 group-hover:opacity-100"
                                  }`}
                                />
                              </button>
                            )}
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              )}

              {/* Layer 3: Manual Add Input (supports comma/space batch add) */}
              <div className="flex items-center gap-1.5 pt-0.5">
                <input
                  type="text"
                  value={newModelInput}
                  onChange={(e) => setNewModelInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      addCustomModel();
                    }
                  }}
                  placeholder={tr("手动添加模型 ID（支持逗号分隔批量添加，如：claude-sonnet-4, gpt-5）", "Add model IDs manually (comma-separated supported)")}
                  className="rw-input flex-1 text-caption font-mono-code py-1"
                />
                <button
                  type="button"
                  onClick={() => addCustomModel()}
                  className="rw-btn text-caption py-1 px-2.5 shrink-0"
                >
                  <Plus className="w-3 h-3" />
                  {tr("添加", "Add")}
                </button>
              </div>
            </div>

            {/* Collapsible Advanced Options */}
            <div
              className="rounded-[var(--radius-md)] border"
              style={{ backgroundColor: "var(--bg-panel)", borderColor: "var(--border-subtle)" }}
            >
              <button
                type="button"
                onClick={() => setAdvancedOpen((v) => !v)}
                className="w-full px-3.5 py-2 flex items-center justify-between text-footnote font-medium text-[var(--text-secondary)] cursor-pointer hover:bg-[var(--bg-hover)]"
              >
                <span>{tr("高级设置（备用 Key 轮换 / 优先级 / 超时）", "Advanced (Backup Keys / Priority / Timeout)")}</span>
                {advancedOpen ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
              </button>

              {advancedOpen && (
                <div
                  className="px-3.5 pb-3.5 pt-2 border-t space-y-3"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <label className="block space-y-1">
                    <span className="text-caption text-[var(--text-secondary)]">
                      {tr("备用故障转移 API Keys（每行一个，429 / 5xx 自动轮换）", "Backup Failover API Keys (one per line, auto-rotated on 429 / 5xx)")}
                    </span>
                    <textarea
                      rows={2}
                      value={extraKeysText}
                      onChange={(e) => setExtraKeysText(e.target.value)}
                      placeholder={tr("可选：填入备用 Key，限流时无缝切换", "Optional: backup keys for seamless rotation")}
                      className="rw-input w-full font-mono-code text-caption resize-y"
                    />
                  </label>
                  <div className="grid grid-cols-2 gap-3">
                    <label className="block space-y-1">
                      <span className="text-caption text-[var(--text-secondary)]">
                        {tr("路由优先级（越小越优先）", "Priority (lower = higher priority)")}
                      </span>
                      <input
                        type="number"
                        min={1}
                        max={999}
                        value={priority}
                        onChange={(e) => setPriority(Number(e.target.value))}
                        className="rw-input w-full font-mono-code text-footnote"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-caption text-[var(--text-secondary)]">
                        {tr("请求超时（秒）", "Timeout (seconds)")}
                      </span>
                      <input
                        type="number"
                        min={10}
                        max={600}
                        value={timeoutSecs}
                        onChange={(e) => setTimeoutSecs(Number(e.target.value))}
                        className="rw-input w-full font-mono-code text-footnote"
                      />
                    </label>
                  </div>
                </div>
              )}
            </div>

            {testResult && (
              <div
                className="rounded-[var(--radius-sm)] border px-3 py-2 text-footnote flex items-center justify-between gap-2"
                style={{
                  backgroundColor: testResult.ok
                    ? "var(--status-ok-soft)"
                    : "var(--status-err-soft)",
                  borderColor: testResult.ok ? "var(--status-ok)" : "var(--status-err)",
                  color: testResult.ok ? "var(--status-ok)" : "var(--status-err)",
                }}
              >
                <span className="break-words">{testResult.message}</span>
                {testResult.latencyMs > 0 && (
                  <span className="font-mono-code shrink-0">{testResult.latencyMs} ms</span>
                )}
              </div>
            )}

            {/* Action Footer */}
            <div
              className="pt-3 border-t flex items-center justify-between gap-2 flex-wrap"
              style={{ borderColor: "var(--border-subtle)" }}
            >
              <div className="flex items-center gap-1.5">
                {editingId && (
                  <>
                    <button
                      type="button"
                      disabled={testingId === editingId}
                      onClick={() => void handleTestProvider(editingId)}
                      className="rw-btn"
                    >
                      <Wifi className="w-3.5 h-3.5" />
                      {testingId === editingId ? tr("测试中...", "Testing...") : tr("测试连通性", "Test Connection")}
                    </button>
                    <button
                      type="button"
                      onClick={async () => {
                        await riffwaveApi.setActiveProvider(editingId);
                        await refreshGatewayStatus();
                        notify("success", tr("已设为默认主路由", "Set as default primary route"), name);
                      }}
                      className="rw-btn"
                    >
                      <Zap className="w-3.5 h-3.5" />
                      {tr("设为默认", "Set Default")}
                    </button>
                    {confirmDeleteId === editingId ? (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => void handleDeleteProvider(editingId)}
                          className="rw-btn rw-btn-danger"
                        >
                          {tr("确认删除", "Confirm delete")}
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(null)}
                          className="rw-btn rw-btn-ghost"
                        >
                          {tr("取消", "Cancel")}
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteId(editingId)}
                        className="rw-btn rw-btn-ghost text-[var(--status-err)]"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        {tr("删除", "Delete")}
                      </button>
                    )}
                  </>
                )}
              </div>

              <button type="submit" disabled={savingProv} className="rw-btn rw-btn-primary px-4">
                <Check className="w-3.5 h-3.5" />
                {savingProv ? tr("保存中...", "Saving...") : tr("保存配置", "Save")}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
