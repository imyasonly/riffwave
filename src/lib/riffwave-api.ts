import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { isLocalProviderUrl } from "@/components/workspaces/ai-studio/model-hub/providerCatalog";
import { t } from "@/lib/i18n-core";
import type {
  AcpAgentOptionsDto,
  AcpAgentStatusDto,
  AgentTodoItem,
  AiChatTurnInput,
  ApplyAppIconResult,
  BackgroundJobDto,
  AgentStatusDto,
  AuditQueryResultDto,
  BinaryInspectionDto,
  BlameLine,
  CommitFileChange,
  CommitGraphPage,
  ConflictFileDto,
  ConnectionTestResultDto,
  CustomCliInputDto,
  CustomToolPluginDto,
  DbAuditQueryResultDto,
  DbConnectionProfileDto,
  DbConnectionTestResultDto,
  DbEngine,
  DbExplainResultDto,
  DbExportFormat,
  DbMcpSettingsDto,
  DbMcpStatusDto,
  DbQueryResultDto,
  DbRowMutationDto,
  DbSchemaTreeDto,
  DbServerMetricsDto,
  DbTableDataRequestDto,
  DbTableStructureDto,
  DeployRecipeDto,
  DetectedCliDto,
  DiagnosticContext,
  DiffSpan,
  DiscoveredLogSourcesDto,
  DiscoveredRoute,
  DocumentInspection,
  EnvironmentProfile,
  FailoverGroupDto,
  FileHistoryEntry,
  FileTreeNode,
  FormatDocumentOptions,
  FormatDocumentResult,
  FormatterProbeEntry,
  FsMutationResult,
  FsRenameResult,
  FullFileText,
  GatewayStatusDto,
  GeneratedCommitMessage,
  GitCommandLogEntry,
  GitFileDiff,
  GitOperationOutcome,
  GitPatchApplyResult,
  GitRepoConfigSnapshot,
  GitRepoStatus,
  GitRepoSummary,
  GitWorktreeEntry,
  GraphCommitNode,
  HexWindowDto,
  HostKeyPromptPayload,
  HostMetricsDto,
  HostProfileDto,
  HttpCollectionsBundle,
  HttpHistoryItem,
  HttpRequestSpec,
  HttpResponseSnapshot,
  ImportSourceDto,
  ImportedSshHostDto,
  IncomingOpenTarget,
  KnownHostEntryDto,
  LaunchScriptSuggestionResultDto,
  LogStreamLine,
  McpServerConfigDto,
  McpServerStatusDto,
  ModelAliasDto,
  MongoMutateRequestDto,
  MongoQueryRequestDto,
  OpsMcpSettingsDto,
  OpsMcpStatusDto,
  ParsedDbUriDto,
  PermissionMode,
  ProviderConfigDto,
  ProviderTestResultDto,
  QueryHistoryEntryDto,
  QuickCommandDto,
  RebaseTodoItem,
  RedactionPreviewDto,
  RedisKeyDetailDto,
  RedisScanResultDto,
  RedisSetKeyInputDto,
  ReflogEntry,
  RemoteProcessDto,
  ReplaceInWorkspaceResult,
  RouteHealthSnapshotDto,
  SavedQueryDto,
  SearchMatchItem,
  SearchRequestOptions,
  SearchWorkspaceResult,
  SessionSummaryDto,
  RemoteFilePreviewDto,
  SftpEntry,
  ShadowCheckpointDto,
  ShellOpenWithStatus,
  SkillSummaryDto,
  SshShellAttachSnapshotDto,
  SshShellSessionDto,
  TerminalProfile,
  TerminalSession,
  SshExecResult,
  SymbolItem,
  SymbolLocation,
  ToolCallRecord,
  TransferSummary,
  TunnelRuleDto,
  TunnelRuntimeDto,
  UpdateSettingsPatch,
  UpdateSnapshotDto,
  UpsertProviderInput,
  UsageRecordDto,
  WindowedFileContent,
  WordDiffHunk,
  WordDiffLine,
  WordDiffResult,
  WorkspaceFileEntry,
  WorktreeInfoDto,
} from "@/types/riffwave";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function callBackend<T>(
  command: string,
  args: Record<string, unknown>,
  fallback: () => Promise<T> | T
): Promise<T> {
  if (isTauriRuntime()) {
    return invoke<T>(command, args);
  }
  return await fallback();
}

/* ==================== Real Local Persistence for Non-Tauri Browser Mode (ZERO fake data!) ==================== */

const STORAGE_PROVIDERS = "rw.harness.providers.v2";
const STORAGE_GATEWAY = "rw.harness.gateway.v2";
const STORAGE_ALIASES = "rw.harness.aliases.v2";
const STORAGE_FAILOVER = "rw.harness.failover.v2";
const STORAGE_USAGE = "rw.harness.usage.v2";
const STORAGE_CHECKPOINTS = "rw.git.checkpoints.v2";
const STORAGE_HTTP_REQUESTS = "rw.http.requests.v2";
const STORAGE_HTTP_ENVS = "rw.http.envs.v2";
const STORAGE_HTTP_HISTORY = "rw.http.history.v2";
const STORAGE_OPS_HOSTS = "rw.ops.hosts.v2";
const STORAGE_OPS_RECIPES = "rw.ops.recipes.v2";
const STORAGE_OPS_QUICK_CMDS = "rw.ops.quick_cmds.v1";
const STORAGE_DB_CONNECTIONS = "rw.db.connections.v1";
const STORAGE_DB_SAVED_QUERIES = "rw.db.savedQueries.v1";
const STORAGE_DB_HISTORY = "rw.db.history.v1";

export function parseHostKeyPromptError(err: unknown): HostKeyPromptPayload | null {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  const prefix = "RW_HOST_KEY_PROMPT::";
  const idx = msg.indexOf(prefix);
  if (idx === -1) return null;
  try {
    return JSON.parse(msg.slice(idx + prefix.length)) as HostKeyPromptPayload;
  } catch {
    return null;
  }
}

interface StoredProvider extends ProviderConfigDto {
  rawApiKey?: string;
  rawExtraKeys?: string[];
}

interface StoredGateway {
  running: boolean;
  host: string;
  port: number;
  localApiKey: string;
  requireLocalAuth: boolean;
  activeProviderId: string | null;
  activeFailoverGroupId: string | null;
}

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage quota errors
  }
}

function maskSecret(raw: string): string {
  const s = raw.trim();
  if (!s) return t("未配置密钥", "Not configured");
  if (s.length <= 10) return `${s.slice(0, 2)}••••••`;
  return `${s.slice(0, 6)}••••••${s.slice(-4)}`;
}

const LEGACY_SEEDED_PROVIDER_IDS = new Set([
  "anthropic-primary",
  "openai-responses",
  "gemini-pro",
]);

function loadLocalProviders(): StoredProvider[] {
  const list = readJson<StoredProvider[]>(STORAGE_PROVIDERS, []);
  const prunedIds = new Set<string>();
  const cleaned = list.filter((p) => {
    const isLegacy = LEGACY_SEEDED_PROVIDER_IDS.has(p.id);
    const hasPrimary = Boolean(p.rawApiKey?.trim());
    const hasExtra = Boolean(p.rawExtraKeys?.some((k) => k.trim()));
    if (isLegacy && !hasPrimary && !hasExtra && !p.hasApiKey) {
      prunedIds.add(p.id);
      return false;
    }
    return true;
  });
  if (prunedIds.size > 0) {
    saveLocalProviders(cleaned);
    const gw = loadLocalGateway();
    if (gw.activeProviderId && prunedIds.has(gw.activeProviderId)) {
      gw.activeProviderId = null;
      saveLocalGateway(gw);
    }
  }
  return cleaned;
}

function saveLocalProviders(list: StoredProvider[]) {
  writeJson(STORAGE_PROVIDERS, list);
}

function stripSecrets(list: StoredProvider[]): ProviderConfigDto[] {
  return [...list]
    .sort((a, b) => a.priority - b.priority)
    .map(({ rawApiKey: _k, rawExtraKeys: _ek, ...pub }) => pub);
}

function loadLocalGateway(): StoredGateway {
  return readJson<StoredGateway>(STORAGE_GATEWAY, {
    running: false,
    host: "127.0.0.1",
    port: 17425,
    localApiKey: "riffwave-local",
    requireLocalAuth: false,
    activeProviderId: null,
    activeFailoverGroupId: null,
  });
}

function saveLocalGateway(gw: StoredGateway) {
  writeJson(STORAGE_GATEWAY, gw);
}

function loadLocalUsage(): UsageRecordDto[] {
  return readJson<UsageRecordDto[]>(STORAGE_USAGE, []);
}

function recordLocalUsage(rec: UsageRecordDto) {
  const next = [rec, ...loadLocalUsage()].slice(0, 100);
  writeJson(STORAGE_USAGE, next);
}

function buildLocalGatewayDto(): GatewayStatusDto {
  const gw = loadLocalGateway();
  const usage = loadLocalUsage();
  const requestsServed = usage.length;
  const failoverEvents = usage.filter((u) => u.failoverAttempt > 0).length;
  const totalTokens = usage.reduce((sum, u) => sum + u.totalTokens, 0);
  const avgLatencyMs =
    requestsServed > 0
      ? Math.round(usage.reduce((sum, u) => sum + u.latencyMs, 0) / requestsServed)
      : 0;
  return {
    running: gw.running,
    host: gw.host,
    port: gw.port,
    endpointUrl: `http://${gw.host}:${gw.port}`,
    localApiKeyMasked: maskSecret(gw.localApiKey),
    requireLocalAuth: gw.requireLocalAuth,
    activeProviderId: gw.activeProviderId,
    activeFailoverGroupId: gw.activeFailoverGroupId,
    requestsServed,
    failoverEvents,
    avgLatencyMs,
    totalTokens,
  };
}

// Active AbortControllers for cancelling browser-mode direct requests
const browserAbortMap = new Map<string, AbortController>();

// Track last workspace path for browser-mode API Lab history recording
let lastHttpWorkspaceKey = "";

function httpRequestsKey(workspacePath: string): string {
  return `${STORAGE_HTTP_REQUESTS}:${workspacePath}`;
}

function httpEnvsKey(workspacePath: string): string {
  return `${STORAGE_HTTP_ENVS}:${workspacePath}`;
}

function httpHistoryKey(workspacePath: string): string {
  return `${STORAGE_HTTP_HISTORY}:${workspacePath}`;
}

function loadLocalHttpRequests(workspacePath: string): HttpRequestSpec[] {
  const list = readJson<HttpRequestSpec[]>(httpRequestsKey(workspacePath), []);
  return Array.isArray(list) ? list : [];
}

function loadLocalHttpEnvs(workspacePath: string): EnvironmentProfile[] {
  const list = readJson<EnvironmentProfile[]>(httpEnvsKey(workspacePath), []);
  if (Array.isArray(list) && list.length > 0) {
    return list;
  }
  return [{ name: "dev", variables: {} }];
}

function loadLocalHttpHistory(workspacePath: string): HttpHistoryItem[] {
  const list = readJson<HttpHistoryItem[]>(httpHistoryKey(workspacePath), []);
  return Array.isArray(list) ? list : [];
}

function loadLocalOpsHosts(): HostProfileDto[] {
  const list = readJson<HostProfileDto[]>(STORAGE_OPS_HOSTS, []);
  return Array.isArray(list) ? list : [];
}

function saveLocalOpsHosts(list: HostProfileDto[]) {
  writeJson(STORAGE_OPS_HOSTS, list);
}

function loadLocalOpsRecipes(): DeployRecipeDto[] {
  const list = readJson<DeployRecipeDto[]>(STORAGE_OPS_RECIPES, []);
  return Array.isArray(list) ? list : [];
}

function saveLocalOpsRecipes(list: DeployRecipeDto[]) {
  writeJson(STORAGE_OPS_RECIPES, list);
}

function loadLocalOpsQuickCmds(): QuickCommandDto[] {
  const list = readJson<QuickCommandDto[]>(STORAGE_OPS_QUICK_CMDS, []);
  return Array.isArray(list) ? list : [];
}

function saveLocalOpsQuickCmds(list: QuickCommandDto[]) {
  writeJson(STORAGE_OPS_QUICK_CMDS, list);
}

function loadLocalDbConnections(): DbConnectionProfileDto[] {
  const list = readJson<DbConnectionProfileDto[]>(STORAGE_DB_CONNECTIONS, []);
  return Array.isArray(list) ? list : [];
}

function saveLocalDbConnections(list: DbConnectionProfileDto[]) {
  writeJson(STORAGE_DB_CONNECTIONS, list);
}

function loadLocalDbSavedQueries(): SavedQueryDto[] {
  const list = readJson<SavedQueryDto[]>(STORAGE_DB_SAVED_QUERIES, []);
  return Array.isArray(list) ? list : [];
}

function saveLocalDbSavedQueries(list: SavedQueryDto[]) {
  writeJson(STORAGE_DB_SAVED_QUERIES, list);
}

function loadLocalDbHistory(): QueryHistoryEntryDto[] {
  const list = readJson<QueryHistoryEntryDto[]>(STORAGE_DB_HISTORY, []);
  return Array.isArray(list) ? list : [];
}

function parseBrowserDbUri(raw: string): ParsedDbUriDto {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(t("连接 URI 不能为空", "Connection URI cannot be empty"));
  if (trimmed === ":memory:" || trimmed.startsWith("sqlite:")) {
    const filePath = trimmed.replace(/^sqlite:(\/\/)?/, "").split("?")[0] || ":memory:";
    return { engine: "sqlite", host: "", port: 0, filePath, tlsMode: "disable" };
  }
  const url = new URL(trimmed);
  const scheme = url.protocol.replace(":", "").toLowerCase();
  const map: Record<string, [DbEngine, number]> = {
    postgres: ["postgres", 5432],
    postgresql: ["postgres", 5432],
    mysql: ["mysql", 3306],
    mariadb: ["mariadb", 3306],
    mssql: ["mssql", 1433],
    sqlserver: ["mssql", 1433],
    clickhouse: ["clickhouse", 8123],
    http: ["clickhouse", 8123],
    https: ["clickhouse", 8443],
    redis: ["redis", 6379],
    rediss: ["redis", 6379],
    mongodb: ["mongodb", 27017],
    "mongodb+srv": ["mongodb", 27017],
  };
  const found = map[scheme];
  if (!found) throw new Error(t(`不支持的连接 URI 协议：${scheme}`, `Unsupported connection URI scheme: ${scheme}`));
  const db = url.pathname.replace(/^\/+/, "") || undefined;
  const sslParam = (url.searchParams.get("sslmode") || "").toLowerCase();
  const tlsMode =
    scheme === "rediss" || scheme === "mongodb+srv" || scheme === "https" || sslParam === "require"
      ? "require"
      : sslParam === "verify-full"
        ? "verify_full"
        : sslParam === "verify-ca"
          ? "verify_ca"
          : sslParam === "prefer"
            ? "prefer"
            : "disable";
  return {
    engine: found[0],
    host: url.hostname || "127.0.0.1",
    port: url.port ? Number(url.port) : found[1],
    database: db,
    username: url.username ? decodeURIComponent(url.username) : undefined,
    password: url.password ? decodeURIComponent(url.password) : undefined,
    authSource: url.searchParams.get("authSource") || undefined,
    tlsMode,
  };
}

export const riffwaveApi = {
  /* ==================== Workspace & Multi-Window / Shell Integration ==================== */
  async pickWorkspaceFolder(): Promise<string | null> {
    if (isTauriRuntime()) {
      const selected = await openDialog({
        directory: true,
        multiple: false,
        title: t("选择本地项目文件夹", "Select Project Folder"),
      });
      if (typeof selected === "string") return selected;
      return null;
    }
    // Browser preview cannot expose arbitrary OS absolute paths via <input webkitdirectory>;
    // return null so UI opens the crisp path-input modal instead of inserting a fake path.
    return null;
  },

  async pickGitRepoFolder(defaultPath?: string): Promise<string | null> {
    if (!isTauriRuntime()) return null;
    const selected = await openDialog({
      directory: true,
      multiple: false,
      defaultPath: defaultPath || undefined,
      title: t("选择 Git 仓库目录", "Select Git Repository Folder"),
    });
    if (typeof selected === "string") return selected;
    return null;
  },

  async pickLocalFiles(): Promise<string[]> {
    if (isTauriRuntime()) {
      const selected = await openDialog({
        directory: false,
        multiple: true,
        title: t("打开本地文件", "Open Local Files"),
      });
      if (Array.isArray(selected)) return selected.filter((p): p is string => typeof p === "string");
      if (typeof selected === "string") return [selected];
      return [];
    }
    return [];
  },

  async takePendingLaunchTargets(): Promise<IncomingOpenTarget[]> {
    return callBackend("app_take_pending_launch_targets", {}, () => []);
  },

  async applyAppIcon(iconId: string): Promise<ApplyAppIconResult | null> {
    return callBackend("app_set_icon", { iconId }, () => null);
  },

  async setTrayLanguage(language: string): Promise<void> {
    return callBackend("app_set_tray_language", { language }, () => undefined);
  },

  async setStartupSplash(enabled: boolean): Promise<void> {
    return callBackend("app_set_startup_splash", { enabled }, () => undefined);
  },

  async notifySplashReady(): Promise<void> {
    return callBackend("app_splash_ready", {}, () => undefined);
  },

  async finishSplash(payload: {
    localCenterX: number;
    localCenterY: number;
    size: number;
    skipHandoff?: boolean;
  }): Promise<void> {
    return callBackend("app_finish_splash", payload, () => undefined);
  },

  async openWorkspaceWindow(workspacePath: string, initialFile?: string): Promise<string> {
    return callBackend(
      "window_open_workspace",
      { workspacePath, initialFile: initialFile ?? null },
      () => {
        const params = new URLSearchParams();
        if (workspacePath.trim()) {
          params.set("workspace", workspacePath.trim());
          params.set("view", "studio");
        }
        if (initialFile?.trim()) {
          params.set("file", initialFile.trim());
        }
        const url = `${window.location.origin}${window.location.pathname}?${params.toString()}`;
        window.open(url, "_blank", "noopener");
        return "browser-window";
      }
    );
  },

  async reportWindowWorkspace(workspacePath: string | null, titleHint?: string | null): Promise<void> {
    return callBackend(
      "window_report_workspace",
      { workspacePath, titleHint: titleHint ?? null },
      () => undefined
    );
  },

  async getShellOpenWithStatus(): Promise<ShellOpenWithStatus> {
    return callBackend("shell_get_open_with_status", {}, () => ({
      supported: false,
      platform: "web",
      registered: false,
      matchesCurrentExe: false,
      registeredExePath: null,
      currentExePath: "",
      extensionCount: 112,
    }));
  },

  async registerShellOpenWith(): Promise<ShellOpenWithStatus> {
    return callBackend("shell_register_open_with", {}, () => {
      throw new Error(
        t(
          "系统右键「打开方式」注册仅在桌面端生效，请运行 `pnpm tauri dev` 或打包后的 RiffWave 桌面端。",
          "System \"Open with\" context-menu registration only works in the desktop app. Run `pnpm tauri dev` or the packaged RiffWave desktop app."
        )
      );
    });
  },

  async unregisterShellOpenWith(): Promise<ShellOpenWithStatus> {
    return callBackend("shell_unregister_open_with", {}, () => {
      throw new Error(
        t(
          "移除系统右键「打开方式」仅在桌面端生效。",
          "Removing system \"Open with\" registration only works in the desktop app."
        )
      );
    });
  },

  async ensureShellOpenWithRegistered(): Promise<ShellOpenWithStatus> {
    return callBackend("shell_ensure_open_with_registered", {}, () => ({
      supported: false,
      platform: "web",
      registered: false,
      matchesCurrentExe: false,
      registeredExePath: null,
      currentExePath: "",
      extensionCount: 141,
    }));
  },

  /* ==================== In-App Updater ==================== */
  async updaterGetState(): Promise<UpdateSnapshotDto> {
    return callBackend("updater_get_state", {}, () => ({
      currentVersion: "0.2.0",
      platform: "web",
      arch: "x86_64",
      installKind: "dev",
      deliveryMode: "release_page",
      phase: "idle",
      source: null,
      availableRelease: null,
      progress: null,
      stagedFilePath: null,
      error: null,
      lastInstallError: null,
      settings: {
        autoCheck: true,
        checkIntervalHours: 12,
        channel: "stable",
        skippedVersion: null,
        lastCheckedAt: null,
      },
    }));
  },

  async updaterUpdateSettings(patch: UpdateSettingsPatch): Promise<UpdateSnapshotDto> {
    return callBackend("updater_update_settings", { patch }, async () => {
      const base = await this.updaterGetState();
      return {
        ...base,
        settings: {
          ...base.settings,
          ...(patch.autoCheck !== undefined ? { autoCheck: patch.autoCheck } : {}),
          ...(patch.checkIntervalHours !== undefined
            ? { checkIntervalHours: patch.checkIntervalHours }
            : {}),
          ...(patch.channel !== undefined ? { channel: patch.channel } : {}),
          ...(patch.skippedVersion !== undefined
            ? { skippedVersion: patch.skippedVersion }
            : {}),
        },
      };
    });
  },

  async updaterCheck(manual: boolean): Promise<UpdateSnapshotDto> {
    return callBackend("updater_check", { manual }, async () => {
      const base = await this.updaterGetState();
      try {
        const resp = await fetch("https://riffwave.top/releases/latest.json");
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        return {
          ...base,
          phase: data?.version && data.version !== base.currentVersion ? "available" : "up_to_date",
          source: "https://riffwave.top/releases/latest.json",
          settings: { ...base.settings, lastCheckedAt: new Date().toISOString() },
        };
      } catch {
        return {
          ...base,
          phase: "idle",
          error: t(
            "浏览器预览模式无法完成原生检查，请打开官网下载或使用桌面端。",
            "Browser preview mode cannot perform native update checks. Download from the website or use the desktop app."
          ),
        };
      }
    });
  },

  async updaterDownload(): Promise<UpdateSnapshotDto> {
    return callBackend("updater_download", {}, () => {
      throw new Error(t("下载更新包仅在 Tauri 桌面端支持。", "Downloading updates is only supported in the Tauri desktop app."));
    });
  },

  async updaterCancelDownload(): Promise<UpdateSnapshotDto> {
    return callBackend("updater_cancel_download", {}, () => this.updaterGetState());
  },

  async updaterInstallAndRestart(): Promise<void> {
    return callBackend("updater_install_and_restart", {}, () => {
      window.open("https://riffwave.top/#download", "_blank", "noopener,noreferrer");
    });
  },

  async updaterOpenExternal(url: string): Promise<void> {
    let safeUrl: string;
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        throw new Error("Only http:// and https:// URLs are allowed.");
      }
      safeUrl = parsed.toString();
    } catch {
      throw new Error("Invalid external URL.");
    }
    return callBackend("updater_open_external", { url: safeUrl }, () => {
      window.open(safeUrl, "_blank", "noopener,noreferrer");
    });
  },

  /* ==================== Bridge / Diagnostics ==================== */
  async listDiagnostics(): Promise<DiagnosticContext[]> {
    return callBackend("bridge_list_diagnostics", {}, () => []);
  },

  async pushDiagnostic(diag: DiagnosticContext): Promise<DiagnosticContext> {
    return callBackend("bridge_push_diagnostic", { diagnostic: diag }, () => diag);
  },

  /* ==================== AI Harness (100% Real State, Zero Fake Data) ==================== */
  async getGatewayStatus(): Promise<GatewayStatusDto> {
    return callBackend("harness_gateway_status", {}, () => buildLocalGatewayDto());
  },

  async toggleGateway(start: boolean, port?: number): Promise<GatewayStatusDto> {
    return callBackend("harness_toggle_gateway", { start, port: port ?? 17425 }, () => {
      const gw = loadLocalGateway();
      if (port && port > 0) gw.port = port;
      if (!isTauriRuntime()) {
        // Honest browser preview state: cannot bind real OS TCP socket without Tauri Rust core
        gw.running = false;
        saveLocalGateway(gw);
        throw new Error(
          t(
            "浏览器预览模式无法绑定本地 TCP 端口，请运行 `pnpm tauri dev` 启动 Rust 桌面端网关。",
            "Browser preview mode cannot bind a local TCP port. Run `pnpm tauri dev` to start the Rust desktop gateway."
          )
        );
      }
      gw.running = start;
      saveLocalGateway(gw);
      return buildLocalGatewayDto();
    });
  },

  async updateGatewaySettings(input: {
    host?: string;
    port?: number;
    localApiKey?: string;
    requireLocalAuth?: boolean;
    activeProviderId?: string | null;
    activeFailoverGroupId?: string | null;
    enableSmartCooldown?: boolean;
    enableSecretRedaction?: boolean;
  }): Promise<GatewayStatusDto> {
    return callBackend("harness_update_gateway_settings", { input }, () => {
      const gw = loadLocalGateway();
      if (input.host?.trim()) gw.host = input.host.trim();
      if (input.port && input.port > 0) gw.port = input.port;
      if (input.localApiKey?.trim()) gw.localApiKey = input.localApiKey.trim();
      if (typeof input.requireLocalAuth === "boolean") gw.requireLocalAuth = input.requireLocalAuth;
      if (input.activeProviderId !== undefined) gw.activeProviderId = input.activeProviderId || null;
      if (input.activeFailoverGroupId !== undefined) gw.activeFailoverGroupId = input.activeFailoverGroupId || null;
      saveLocalGateway(gw);
      return buildLocalGatewayDto();
    });
  },

  async listProviders(): Promise<ProviderConfigDto[]> {
    return callBackend("harness_list_providers", {}, () => stripSecrets(loadLocalProviders()));
  },

  async upsertProvider(input: UpsertProviderInput): Promise<ProviderConfigDto[]> {
    return callBackend("harness_upsert_provider", { input }, () => {
      const current = loadLocalProviders();
      const id = input.id?.trim() || `prov-${Date.now()}`;
      const existing = current.find((p) => p.id === id);

      const rawKey =
        input.apiKey !== undefined && (input.apiKey.trim().length > 0 || input.replaceEmptyKey)
          ? input.apiKey.trim()
          : existing?.rawApiKey ?? "";
      const rawExtra =
        input.extraApiKeys !== undefined
          ? input.extraApiKeys.map((s) => s.trim()).filter(Boolean)
          : existing?.rawExtraKeys ?? [];

      const models = Array.from(
        new Set([input.defaultModel.trim(), ...(input.models ?? []).map((m) => m.trim())].filter(Boolean))
      );

      const keyCount = (rawKey ? 1 : 0) + rawExtra.length;
      const next: StoredProvider = {
        id,
        name: input.name.trim(),
        protocol: input.protocol,
        baseUrl: input.baseUrl.trim(),
        rawApiKey: rawKey,
        rawExtraKeys: rawExtra,
        apiKeyMasked: maskSecret(rawKey),
        hasApiKey: keyCount > 0,
        keyCount,
        extraApiKeysMasked: rawExtra.map(maskSecret),
        defaultModel: input.defaultModel.trim(),
        models,
        modelAliases: existing?.modelAliases ?? {},
        priority: input.priority,
        enabled: input.enabled,
        timeoutSecs: input.timeoutSecs ?? existing?.timeoutSecs ?? 120,
        avgLatencyMs: existing?.avgLatencyMs ?? 0,
        totalTokens: existing?.totalTokens ?? 0,
      };

      const updated = existing
        ? current.map((p) => (p.id === id ? next : p))
        : [...current, next];
      saveLocalProviders(updated);

      const gw = loadLocalGateway();
      if (!gw.activeProviderId && next.enabled && (next.hasApiKey || isLocalProviderUrl(next.baseUrl))) {
        gw.activeProviderId = next.id;
        saveLocalGateway(gw);
      }
      return stripSecrets(updated);
    });
  },

  async deleteProvider(providerId: string): Promise<ProviderConfigDto[]> {
    return callBackend("harness_delete_provider", { providerId }, () => {
      const updated = loadLocalProviders().filter((p) => p.id !== providerId);
      saveLocalProviders(updated);
      const gw = loadLocalGateway();
      if (gw.activeProviderId === providerId) {
        gw.activeProviderId = updated.find((p) => p.enabled)?.id ?? null;
        saveLocalGateway(gw);
      }
      return stripSecrets(updated);
    });
  },

  async setActiveProvider(providerId: string | null): Promise<ProviderConfigDto[]> {
    return callBackend("harness_set_active_provider", { providerId }, () => {
      const gw = loadLocalGateway();
      gw.activeProviderId = providerId;
      saveLocalGateway(gw);
      return stripSecrets(loadLocalProviders());
    });
  },

  async testProvider(providerId: string, model?: string): Promise<ProviderTestResultDto> {
    return callBackend("harness_test_provider", { providerId, model: model || null }, async () => {
      const prov = loadLocalProviders().find((p) => p.id === providerId);
      if (!prov) {
        return {
          ok: false,
          providerId,
          model: model ?? "",
          latencyMs: 0,
          message: t("未找到该模型供应商配置。", "Model provider configuration not found."),
        };
      }
      const targetModel = model?.trim() || prov.defaultModel;
      const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(prov.baseUrl);
      if (!prov.rawApiKey && !isLocalEndpoint) {
        return {
          ok: false,
          providerId,
          model: targetModel,
          latencyMs: 0,
          message: t("尚未填写 API Key，请编辑此供应商并填入有效密钥。", "API key is missing. Edit this provider and enter a valid key."),
        };
      }
      const started = performance.now();
      try {
        const res = await runBrowserDirectCompletion(prov, targetModel, [{ role: "user", content: "ping" }], {
          systemPrompt: "Reply OK.",
          maxTokens: 8,
          temperature: 0,
        });
        const latencyMs = Math.round(performance.now() - started);
        return {
          ok: true,
          providerId,
          model: res.model,
          latencyMs,
          message: t(`真实接口连通成功（${latencyMs} ms）`, `Connection succeeded (${latencyMs} ms)`),
        };
      } catch (err) {
        return {
          ok: false,
          providerId,
          model: targetModel,
          latencyMs: Math.round(performance.now() - started),
          message: err instanceof Error ? err.message : String(err),
        };
      }
    });
  },

  async listAliases(): Promise<ModelAliasDto[]> {
    return callBackend("harness_list_aliases", {}, () => readJson<ModelAliasDto[]>(STORAGE_ALIASES, []));
  },

  async upsertAlias(input: ModelAliasDto): Promise<ModelAliasDto[]> {
    return callBackend("harness_upsert_alias", { input }, () => {
      const list = readJson<ModelAliasDto[]>(STORAGE_ALIASES, []);
      const exists = list.some((a) => a.alias === input.alias);
      const next = exists ? list.map((a) => (a.alias === input.alias ? input : a)) : [...list, input];
      writeJson(STORAGE_ALIASES, next);
      return next;
    });
  },

  async deleteAlias(alias: string): Promise<ModelAliasDto[]> {
    return callBackend("harness_delete_alias", { alias }, () => {
      const next = readJson<ModelAliasDto[]>(STORAGE_ALIASES, []).filter((a) => a.alias !== alias);
      writeJson(STORAGE_ALIASES, next);
      return next;
    });
  },

  async listFailoverGroups(): Promise<FailoverGroupDto[]> {
    return callBackend("harness_list_failover_groups", {}, () => readJson<FailoverGroupDto[]>(STORAGE_FAILOVER, []));
  },

  async upsertFailoverGroup(input: FailoverGroupDto): Promise<FailoverGroupDto[]> {
    return callBackend("harness_upsert_failover_group", { input }, () => {
      const list = readJson<FailoverGroupDto[]>(STORAGE_FAILOVER, []);
      const id = input.id.trim() || `fg-${Date.now()}`;
      const record = { ...input, id };
      const exists = list.some((g) => g.id === id);
      const next = exists ? list.map((g) => (g.id === id ? record : g)) : [...list, record];
      writeJson(STORAGE_FAILOVER, next);
      return next;
    });
  },

  async deleteFailoverGroup(groupId: string): Promise<FailoverGroupDto[]> {
    return callBackend("harness_delete_failover_group", { groupId }, () => {
      const next = readJson<FailoverGroupDto[]>(STORAGE_FAILOVER, []).filter((g) => g.id !== groupId);
      writeJson(STORAGE_FAILOVER, next);
      return next;
    });
  },

  async listUsage(limit = 50): Promise<UsageRecordDto[]> {
    return callBackend("harness_list_usage", { limit }, () => loadLocalUsage().slice(0, limit));
  },

  async clearUsage(): Promise<void> {
    return callBackend("harness_clear_usage", {}, () => undefined);
  },

  async fetchProviderModels(input: {
    providerId?: string;
    protocol: string;
    baseUrl: string;
    apiKey?: string;
  }): Promise<string[]> {
    return callBackend(
      "harness_fetch_provider_models",
      {
        input: {
          providerId: input.providerId ?? null,
          protocol: input.protocol,
          baseUrl: input.baseUrl,
          apiKey: input.apiKey ?? null,
        },
      },
      () => {
        throw new Error(t("拉取上游模型列表需在 Tauri 桌面端运行。", "Fetching upstream models requires the Tauri desktop app."));
      }
    );
  },

  async discoverLocalImports(): Promise<ImportSourceDto[]> {
    return callBackend("harness_discover_local_imports", {}, () => []);
  },

  async applyLocalImports(refIds: string[]): Promise<ProviderConfigDto[]> {
    return callBackend("harness_apply_local_imports", { refIds }, () => []);
  },

  async getRouteHealth(): Promise<RouteHealthSnapshotDto> {
    return callBackend("harness_route_health", {}, () => ({
      enableSmartCooldown: true,
      enableSecretRedaction: false,
      redactionsTotal: 0,
      providers: [],
    }));
  },

  async resetRouteHealth(providerId?: string): Promise<RouteHealthSnapshotDto> {
    return callBackend(
      "harness_reset_route_health",
      { providerId: providerId ?? null },
      () => ({
        enableSmartCooldown: true,
        enableSecretRedaction: false,
        redactionsTotal: 0,
        providers: [],
      })
    );
  },

  async previewRedaction(text: string): Promise<RedactionPreviewDto> {
    return callBackend("harness_preview_redaction", { text }, () => ({
      redactedText: text,
      restoredText: text,
      matches: [],
    }));
  },

  async detectLocalClis(): Promise<DetectedCliDto[]> {
    return callBackend("harness_detect_clis", {}, () => [
      {
        id: "claude_code",
        name: "Claude Code",
        command: "claude",
        installed: false,
        installHint: "npm install -g @anthropic-ai/claude-code",
        protocolTarget: "stream-json",
      },
      {
        id: "codex_cli",
        name: "Codex CLI",
        command: "codex",
        installed: false,
        installHint: "npm install -g @openai/codex",
        protocolTarget: "jsonl",
      },
      {
        id: "deepseek_harness",
        name: "DeepSeek Harness",
        command: "dsh",
        installed: false,
        installHint: "npm install -g @deepseek-ai/dsh",
        protocolTarget: "dsh-json",
      },
      {
        id: "work_buddy",
        name: "CodeBuddy / WorkBuddy",
        command: "codebuddy",
        installed: false,
        installHint: t("安装 CodeBuddy / WorkBuddy CLI（codebuddy / cbc）并加入系统 PATH", "Install CodeBuddy / WorkBuddy CLI (codebuddy / cbc) and add to PATH"),
        protocolTarget: "openai",
      },
      {
        id: "gemini_cli",
        name: "Gemini CLI",
        command: "gemini",
        installed: false,
        installHint: "npm install -g @google/gemini-cli",
        protocolTarget: "gemini-cli",
      },
      {
        id: "opencode",
        name: "OpenCode",
        command: "opencode",
        installed: false,
        installHint: "npm install -g opencode-ai",
        protocolTarget: "opencode",
      },
      {
        id: "aider",
        name: "Aider",
        command: "aider",
        installed: false,
        installHint: "pip install aider-chat",
        protocolTarget: "cli",
      },
    ]);
  },

  async upsertCustomCli(input: CustomCliInputDto): Promise<DetectedCliDto[]> {
    return callBackend("harness_upsert_custom_cli", { input }, () => {
      throw new Error(t("添加自定义 CLI / ACP Agent 需在 Tauri 桌面端中执行。", "Adding a custom CLI / ACP Agent requires the Tauri desktop app."));
    });
  },

  async deleteCustomCli(id: string): Promise<DetectedCliDto[]> {
    return callBackend("harness_delete_custom_cli", { id }, () => []);
  },

  /* ==================== Agent Approvals, Questions, Sessions & Jobs ==================== */
  async resolveApproval(
    requestId: string,
    decision: "allow_once" | "allow_session" | "reject",
    reason?: string
  ): Promise<boolean> {
    return callBackend("harness_resolve_approval", { requestId, decision, reason: reason ?? null }, () => false);
  },

  async answerQuestion(questionId: string, answer: string): Promise<boolean> {
    return callBackend("harness_answer_question", { questionId, answer }, () => false);
  },

  async listAgentSessions(): Promise<SessionSummaryDto[]> {
    return callBackend("harness_list_sessions", {}, () => []);
  },

  async deleteAgentSession(sessionId: string): Promise<boolean> {
    return callBackend("harness_delete_session", { sessionId }, () => false);
  },

  async compactSession(sessionId: string, providerId?: string, model?: string): Promise<string> {
    return callBackend(
      "harness_compact_session",
      { sessionId, providerId: providerId ?? null, model: model ?? null },
      () => {
        throw new Error(t("会话压缩需要 Tauri 桌面端会话日志支持。", "Session compaction requires Tauri desktop session logs."));
      }
    );
  },

  async listJobs(sessionId?: string): Promise<BackgroundJobDto[]> {
    return callBackend("harness_list_jobs", { sessionId: sessionId ?? null }, () => []);
  },

  async startJob(sessionId: string, workspacePath: string, command: string): Promise<BackgroundJobDto> {
    return callBackend("harness_start_job", { sessionId, workspacePath, command }, () => {
      throw new Error(t("运行本地启动脚本需要 Tauri 桌面端 Rust 进程支持。", "Running local launch scripts requires the Tauri desktop process runner."));
    });
  },

  async stopJob(jobId: string): Promise<boolean> {
    return callBackend("harness_stop_job", { jobId }, () => false);
  },

  async suggestLaunchScripts(params: {
    workspacePath: string;
    providerId?: string;
    model?: string;
    userHint?: string;
    existingCommands?: string[];
  }): Promise<LaunchScriptSuggestionResultDto> {
    return callBackend(
      "harness_suggest_launch_scripts",
      {
        workspacePath: params.workspacePath,
        providerId: params.providerId ?? null,
        model: params.model ?? null,
        userHint: params.userHint ?? null,
        existingCommands: params.existingCommands ?? [],
      },
      () => {
        throw new Error(t("AI 一键识别启动脚本需在 Tauri 桌面端扫描本地项目配置。", "Auto-detecting launch scripts requires the Tauri desktop app to scan project files."));
      }
    );
  },

  /* ==================== Persistent ACP Agents & Dynamic Option Probing ==================== */
  async listAcpAgents(): Promise<AcpAgentStatusDto[]> {
    return callBackend("harness_list_acp_agents", {}, () => [
      {
        id: "acp:claude",
        name: "Claude Code (ACP)",
        command: "npx",
        args: ["-y", "@agentclientprotocol/claude-agent-acp@0.101.0"],
        viaNpx: true,
        installed: false,
        installHint: t("需要 Node.js / npx（首次启动自动缓存 claude-agent-acp）", "Requires Node.js / npx (caches claude-agent-acp on first launch)"),
        custom: false,
      },
      {
        id: "acp:codex",
        name: "Codex CLI (ACP)",
        command: "npx",
        args: ["-y", "@agentclientprotocol/codex-acp@2.5.0"],
        viaNpx: true,
        installed: false,
        installHint: t("需要 Node.js / npx（首次启动自动缓存 codex-acp）", "Requires Node.js / npx (caches codex-acp on first launch)"),
        custom: false,
      },
      {
        id: "acp:dsh",
        name: "DeepSeek Harness (ACP)",
        command: "dsh",
        args: ["--profile", "acp"],
        viaNpx: false,
        installed: false,
        installHint: "npm install -g @deepseek-ai/dsh",
        custom: false,
      },
      {
        id: "acp:codebuddy",
        name: "CodeBuddy CLI (ACP)",
        command: "codebuddy",
        args: ["--acp"],
        viaNpx: false,
        installed: false,
        installHint: t("安装 CodeBuddy CLI 并确保 `codebuddy` 在 PATH 中", "Install CodeBuddy CLI and ensure `codebuddy` is in PATH"),
        custom: false,
      },
      {
        id: "acp:kimi",
        name: "Kimi CLI (ACP)",
        command: "npx",
        args: ["-y", "@moonshot-ai/kimi-code@2.5.2", "acp"],
        viaNpx: true,
        installed: false,
        installHint: t("需要 Node.js 22.19+ 并先运行 kimi 登录", "Requires Node.js 22.19+ and `kimi` login first"),
        custom: false,
      },
      {
        id: "acp:opencode",
        name: "OpenCode (ACP)",
        command: "opencode",
        args: ["acp"],
        viaNpx: false,
        installed: false,
        installHint: "npm install -g opencode-ai",
        custom: false,
      },
      {
        id: "acp:pi",
        name: "PI CLI (ACP)",
        command: "npx",
        args: ["-y", "pi-acp@0.0.34"],
        viaNpx: true,
        installed: false,
        installHint: t("需要 Node.js / npx（首次启动自动缓存 pi-acp）", "Requires Node.js / npx (caches pi-acp on first launch)"),
        custom: false,
      },
      {
        id: "acp:omp",
        name: "OMP CLI (ACP)",
        command: "omp",
        args: ["acp"],
        viaNpx: false,
        installed: false,
        installHint: t("安装 OMP CLI 并确保 `omp` 在 PATH 中", "Install OMP CLI and ensure `omp` is in PATH"),
        custom: false,
      },
    ]);
  },

  async probeAcpOptions(agentId: string): Promise<AcpAgentOptionsDto> {
    return callBackend("harness_probe_acp_options", { agentId }, () => {
      throw new Error(t("探测 ACP Agent 模型与模式需在 Tauri 桌面端运行。", "Probing ACP Agent models and modes requires the Tauri desktop app."));
    });
  },

  async setAcpConfigOption(
    sessionId: string,
    configId: string,
    value: string
  ): Promise<AcpAgentOptionsDto | null> {
    return callBackend(
      "harness_set_acp_config_option",
      { sessionId, configId, value },
      () => null
    );
  },

  async closeAcpSession(sessionId: string): Promise<boolean> {
    return callBackend("harness_close_acp_session", { sessionId }, () => false);
  },

  /* ==================== MCP Servers, Skills & Custom Tool Plugins ==================== */
  async listMcpServers(workspacePath?: string): Promise<McpServerStatusDto[]> {
    return callBackend(
      "harness_list_mcp_servers",
      { workspacePath: workspacePath || null },
      () => readJson<McpServerConfigDto[]>("rw.mcp.servers.v1", []).map((config) => ({
        config,
        state: "disconnected",
        tools: [],
      }))
    );
  },

  async upsertMcpServer(config: McpServerConfigDto): Promise<McpServerStatusDto[]> {
    return callBackend("harness_upsert_mcp_server", { config }, () => {
      const list = readJson<McpServerConfigDto[]>("rw.mcp.servers.v1", []);
      const id = config.id.trim() || `mcp-${Date.now()}`;
      const record = { ...config, id };
      const next = list.some((c) => c.id === id)
        ? list.map((c) => (c.id === id ? record : c))
        : [...list, record];
      writeJson("rw.mcp.servers.v1", next);
      return next.map((c) => ({ config: c, state: "disconnected", tools: [] }));
    });
  },

  async deleteMcpServer(serverId: string): Promise<McpServerStatusDto[]> {
    return callBackend("harness_delete_mcp_server", { serverId }, () => {
      const next = readJson<McpServerConfigDto[]>("rw.mcp.servers.v1", []).filter((c) => c.id !== serverId);
      writeJson("rw.mcp.servers.v1", next);
      return next.map((c) => ({ config: c, state: "disconnected", tools: [] }));
    });
  },

  async probeMcpServer(serverId: string, workspacePath?: string): Promise<McpServerStatusDto> {
    return callBackend(
      "harness_probe_mcp_server",
      { serverId, workspacePath: workspacePath || null },
      () => {
        throw new Error(t("MCP 服务器实时连接探测需在 Tauri 桌面端运行。", "Live MCP server probing requires the Tauri desktop app."));
      }
    );
  },

  async listSkills(workspacePath?: string): Promise<SkillSummaryDto[]> {
    return callBackend("harness_list_skills", { workspacePath: workspacePath || null }, () => []);
  },

  async saveSkill(params: {
    workspacePath?: string;
    scope: "workspace" | "global";
    name: string;
    description: string;
    body: string;
  }): Promise<SkillSummaryDto> {
    return callBackend(
      "harness_save_skill",
      {
        workspacePath: params.workspacePath || null,
        scope: params.scope,
        name: params.name,
        description: params.description,
        body: params.body,
      },
      () => {
        throw new Error(t("写入 SKILL.md 文件需在 Tauri 桌面端运行。", "Writing SKILL.md files requires the Tauri desktop app."));
      }
    );
  },

  async toggleSkill(name: string, enabled: boolean): Promise<boolean> {
    return callBackend("harness_toggle_skill", { name, enabled }, () => false);
  },

  async listPlugins(workspacePath?: string): Promise<CustomToolPluginDto[]> {
    return callBackend(
      "harness_list_plugins",
      { workspacePath: workspacePath || null },
      () => readJson<CustomToolPluginDto[]>("rw.plugins.v1", [])
    );
  },

  async upsertPlugin(plugin: CustomToolPluginDto): Promise<CustomToolPluginDto[]> {
    return callBackend("harness_upsert_plugin", { plugin }, () => {
      const list = readJson<CustomToolPluginDto[]>("rw.plugins.v1", []);
      const id = plugin.id.trim() || `plug-${Date.now()}`;
      const record = { ...plugin, id };
      const next = list.some((p) => p.id === id)
        ? list.map((p) => (p.id === id ? record : p))
        : [...list, record];
      writeJson("rw.plugins.v1", next);
      return next;
    });
  },

  async deletePlugin(pluginId: string): Promise<CustomToolPluginDto[]> {
    return callBackend("harness_delete_plugin", { pluginId }, () => {
      const next = readJson<CustomToolPluginDto[]>("rw.plugins.v1", []).filter((p) => p.id !== pluginId);
      writeJson("rw.plugins.v1", next);
      return next;
    });
  },

  async togglePlugin(pluginId: string, enabled: boolean): Promise<CustomToolPluginDto[]> {
    return callBackend("harness_toggle_plugin", { pluginId, enabled }, () => {
      const next = readJson<CustomToolPluginDto[]>("rw.plugins.v1", []).map((p) =>
        p.id === pluginId ? { ...p, enabled } : p
      );
      writeJson("rw.plugins.v1", next);
      return next;
    });
  },

  async listWorktrees(workspacePath: string): Promise<WorktreeInfoDto[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("harness_list_worktrees", { workspacePath }, () => []);
  },

  async removeWorktree(
    workspacePath: string,
    worktreePath: string,
    deleteBranch?: string,
    force = false
  ): Promise<WorktreeInfoDto[]> {
    return callBackend(
      "harness_remove_worktree",
      { workspacePath, worktreePath, deleteBranch: deleteBranch ?? null, force },
      () => []
    );
  },

  async cancelAiSession(sessionId: string): Promise<boolean> {
    if (!isTauriRuntime()) {
      const ctrl = browserAbortMap.get(sessionId);
      if (ctrl) {
        ctrl.abort();
        browserAbortMap.delete(sessionId);
        return true;
      }
      return false;
    }
    return invoke<boolean>("harness_cancel_session", { sessionId });
  },

  async sendAiPrompt(params: {
    workspacePath: string;
    prompt: string;
    sessionId?: string;
    history?: AiChatTurnInput[];
    providerId?: string;
    model?: string;
    cliId?: string;
    engineId?: string;
    useWorktree: boolean;
    systemPrompt?: string;
    temperature?: number;
    maxTokens?: number;
    permissionMode?: PermissionMode;
    planMode?: boolean;
    autoCheckpoint?: boolean;
    routeViaGateway?: boolean;
    externalSessionId?: string;
    acpModel?: string;
    acpEffort?: string;
    acpMode?: string;
    maxSteps?: number;
    diagnostic?: DiagnosticContext | null;
  }): Promise<{
    reply: string;
    thinking?: string | null;
    toolCalls?: ToolCallRecord[];
    todos?: AgentTodoItem[];
    checkpointRef?: string | null;
    externalSessionId?: string | null;
    stepsUsed?: number;
    providerName: string;
    model: string;
    latencyMs: number;
    tokensUsed: number;
  }> {
    return callBackend(
      "harness_send_prompt",
      {
        workspacePath: params.workspacePath,
        prompt: params.prompt,
        sessionId: params.sessionId ?? null,
        history: params.history ?? [],
        providerId: params.providerId ?? null,
        model: params.model ?? null,
        cliId: params.cliId ?? null,
        engineId: params.engineId ?? params.cliId ?? "native_agent",
        useWorktree: params.useWorktree,
        systemPrompt: params.systemPrompt ?? null,
        temperature: params.temperature ?? null,
        maxTokens: params.maxTokens ?? null,
        permissionMode: params.permissionMode ?? "workspace_write",
        planMode: params.planMode ?? false,
        autoCheckpoint: params.autoCheckpoint ?? true,
        routeViaGateway: params.routeViaGateway ?? false,
        externalSessionId: params.externalSessionId ?? null,
        acpModel: params.acpModel ?? null,
        acpEffort: params.acpEffort ?? null,
        acpMode: params.acpMode ?? null,
        maxSteps: params.maxSteps ?? null,
        diagnostic: params.diagnostic ?? null,
      },
      async () => {
        const effEngine = params.engineId ?? params.cliId ?? "native_agent";
        if (
          effEngine &&
          effEngine !== "direct" &&
          effEngine !== "direct_chat" &&
          effEngine !== "native_agent"
        ) {
          throw new Error(
            t(
              "本机编码 Agent CLI / ACP（Claude Code / Codex / DeepSeek Harness / CodeBuddy 等）需要通过 Tauri 桌面端 Rust 引擎拉起，请运行 `pnpm tauri dev`。",
              "Local coding Agent CLI / ACP (Claude Code, Codex, DeepSeek Harness, CodeBuddy, etc.) must be launched via the Tauri desktop Rust engine. Run `pnpm tauri dev`."
            )
          );
        }

        const providers = loadLocalProviders();
        const gw = loadLocalGateway();
        const prov =
          providers.find((p) => p.id === params.providerId && p.enabled) ??
          providers.find((p) => p.id === gw.activeProviderId && p.enabled) ??
          providers.find((p) => p.enabled);

        if (!prov) {
          throw new Error(
            t(
              "尚未配置可用的模型供应商。请点击「模型与路由中心」添加 API Key（如 Anthropic、OpenAI、Gemini、DeepSeek 或本地 Ollama）。",
              "No enabled model provider configured. Open Model & Routing Hub to add an API key (e.g., Anthropic, OpenAI, Gemini, DeepSeek, or local Ollama)."
            )
          );
        }

        const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?/i.test(prov.baseUrl);
        if (!prov.rawApiKey && !isLocalEndpoint) {
          throw new Error(
            t(
              `供应商「${prov.name}」尚未填入 API Key，请先在「模型与路由中心」补全密钥。`,
              `Provider "${prov.name}" has no API key configured. Add one in Model & Routing Hub.`
            )
          );
        }

        const targetModel = params.model?.trim() || prov.defaultModel;
        const sid = params.sessionId || `browser-${Date.now()}`;
        const controller = new AbortController();
        browserAbortMap.set(sid, controller);
        const started = performance.now();

        const turns: AiChatTurnInput[] = [
          ...(params.history ?? []),
          {
            role: "user",
            content: params.diagnostic
              ? `${params.prompt}\n\n[${t("诊断上下文", "Diagnostic Context")}: ${params.diagnostic.title}]\n${params.diagnostic.summary}\n\`\`\`\n${params.diagnostic.rawExcerpt}\n\`\`\``
              : params.prompt,
          },
        ];

        try {
          const result = await runBrowserDirectCompletion(prov, targetModel, turns, {
            systemPrompt: params.systemPrompt,
            temperature: params.temperature,
            maxTokens: params.maxTokens,
            signal: controller.signal,
          });
          const latencyMs = Math.round(performance.now() - started);

          recordLocalUsage({
            id: `u-${Date.now()}`,
            timestamp: new Date().toISOString(),
            providerId: prov.id,
            providerLabel: prov.name,
            requestedModel: targetModel,
            upstreamModel: result.model,
            clientProtocol: prov.protocol,
            upstreamProtocol: prov.protocol,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            totalTokens: result.tokensUsed,
            latencyMs,
            statusCode: 200,
            succeeded: true,
            failoverAttempt: 0,
          });

          return {
            reply: result.reply,
            providerName: prov.name,
            model: result.model,
            latencyMs,
            tokensUsed: result.tokensUsed,
          };
        } catch (err) {
          const latencyMs = Math.round(performance.now() - started);
          const msg = err instanceof Error ? err.message : String(err);
          recordLocalUsage({
            id: `u-${Date.now()}`,
            timestamp: new Date().toISOString(),
            providerId: prov.id,
            providerLabel: prov.name,
            requestedModel: targetModel,
            upstreamModel: targetModel,
            clientProtocol: prov.protocol,
            upstreamProtocol: prov.protocol,
            inputTokens: 0,
            outputTokens: 0,
            totalTokens: 0,
            latencyMs,
            statusCode: null,
            succeeded: false,
            failoverAttempt: 0,
            errorMessage: msg,
          });
          if (controller.signal.aborted) {
            throw new Error(t("已停止生成", "Generation stopped"));
          }
          throw err;
        } finally {
          browserAbortMap.delete(sid);
        }
      }
    );
  },

  /* ==================== Code & Diff ==================== */
  async buildFileTree(
    workspacePath: string,
    includeIgnored: boolean,
    maxDepth = 20
  ): Promise<FileTreeNode[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("code_build_file_tree", { workspacePath, includeIgnored, maxDepth }, () => []);
  },

  async listDirectory(
    workspacePath: string,
    relativeDir: string,
    includeIgnored = false
  ): Promise<FileTreeNode[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("code_list_dir", { workspacePath, relativeDir, includeIgnored }, () => []);
  },

  async readFileWindow(workspacePath: string, relativePath: string, startLine: number, limit: number): Promise<WindowedFileContent> {
    return callBackend("code_read_window", { workspacePath, relativePath, startLine, limit }, () => {
      throw new Error(t("浏览器预览模式无法直接读取本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot read local disk files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async readFullFileText(workspacePath: string, relativePath: string, maxBytes = 2 * 1024 * 1024): Promise<FullFileText> {
    return callBackend("code_read_full_text", { workspacePath, relativePath, maxBytes }, () => {
      throw new Error(t("浏览器预览模式无法直接读取本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot read local disk files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async writeFileAtomic(workspacePath: string, relativePath: string, content: string): Promise<void> {
    return callBackend("code_write_file", { workspacePath, relativePath, content }, () => {
      throw new Error(t("浏览器预览模式无法直接写入本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot write local disk files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async createFile(workspacePath: string, relativePath: string, content?: string): Promise<FsMutationResult> {
    return callBackend("code_create_file", { workspacePath, relativePath, content: content ?? null }, () => {
      throw new Error(t("浏览器预览模式无法在本地磁盘创建文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot create local files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async createDir(workspacePath: string, relativePath: string): Promise<FsMutationResult> {
    return callBackend("code_create_dir", { workspacePath, relativePath }, () => {
      throw new Error(t("浏览器预览模式无法在本地磁盘创建目录，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot create local directories. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async renamePath(workspacePath: string, oldRelativePath: string, newRelativePath: string): Promise<FsRenameResult> {
    return callBackend("code_rename_path", { workspacePath, oldRelativePath, newRelativePath }, () => {
      throw new Error(t("浏览器预览模式无法重命名本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot rename local files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async copyPath(workspacePath: string, srcRelativePath: string, destRelativePath: string): Promise<FsMutationResult> {
    return callBackend("code_copy_path", { workspacePath, srcRelativePath, destRelativePath }, () => {
      throw new Error(t("浏览器预览模式无法复制本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot copy local files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async deletePath(workspacePath: string, relativePath: string): Promise<FsMutationResult> {
    return callBackend("code_delete_path", { workspacePath, relativePath }, () => {
      throw new Error(t("浏览器预览模式无法删除本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot delete local files. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async revealInExplorer(workspacePath: string, relativePath?: string): Promise<void> {
    return callBackend(
      "code_reveal_in_explorer",
      { workspacePath, relativePath: relativePath || null },
      () => {
        throw new Error(t("浏览器预览模式无法打开本地资源管理器，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot open the OS file explorer. Run `pnpm tauri dev` to start the desktop app."));
      }
    );
  },

  async searchWorkspace(
    workspacePath: string,
    query: string,
    isRegex: boolean,
    caseSensitive: boolean,
    glob?: string
  ): Promise<SearchMatchItem[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("code_search_workspace", { workspacePath, query, isRegex, caseSensitive, glob: glob || null }, () => []);
  },

  async searchWorkspaceV2(
    workspacePath: string,
    options: SearchRequestOptions
  ): Promise<SearchWorkspaceResult> {
    if (!workspacePath.trim() || !options.query.trim()) {
      return {
        query: options.query,
        matches: [],
        totalMatches: 0,
        filesSearched: 0,
        filesWithMatches: 0,
        truncated: false,
        elapsedMs: 0,
      };
    }
    return callBackend(
      "code_search_workspace_v2",
      {
        workspacePath,
        options: {
          query: options.query,
          isRegex: options.isRegex ?? false,
          caseSensitive: options.caseSensitive ?? false,
          wholeWord: options.wholeWord ?? false,
          includeGlobs: options.includeGlobs ?? [],
          excludeGlobs: options.excludeGlobs ?? [],
          scopePath: options.scopePath ?? null,
          respectGitignore: options.respectGitignore ?? true,
          includeHidden: options.includeHidden ?? false,
          maxResults: options.maxResults ?? 2000,
        },
      },
      () => ({
        query: options.query,
        matches: [],
        totalMatches: 0,
        filesSearched: 0,
        filesWithMatches: 0,
        truncated: false,
        elapsedMs: 0,
      })
    );
  },

  async replaceInWorkspace(
    workspacePath: string,
    options: SearchRequestOptions,
    replacement: string,
    dryRun: boolean,
    targetFiles?: string[] | null
  ): Promise<ReplaceInWorkspaceResult> {
    return callBackend(
      "code_replace_in_workspace",
      {
        workspacePath,
        options: {
          query: options.query,
          isRegex: options.isRegex ?? false,
          caseSensitive: options.caseSensitive ?? false,
          wholeWord: options.wholeWord ?? false,
          includeGlobs: options.includeGlobs ?? [],
          excludeGlobs: options.excludeGlobs ?? [],
          scopePath: options.scopePath ?? null,
          respectGitignore: options.respectGitignore ?? true,
          includeHidden: options.includeHidden ?? false,
          maxResults: options.maxResults ?? 5000,
        },
        replacement,
        dryRun,
        targetFiles: targetFiles ?? null,
      },
      () => {
        throw new Error(t("浏览器预览模式无法批量修改本地磁盘文件，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot batch-modify local files. Run `pnpm tauri dev` to start the desktop app."));
      }
    );
  },

  async listWorkspaceFiles(
    workspacePath: string,
    options?: { maxFiles?: number; includeIgnored?: boolean }
  ): Promise<WorkspaceFileEntry[]> {
    if (!workspacePath.trim()) return [];
    return callBackend(
      "code_list_files",
      {
        workspacePath,
        maxFiles: options?.maxFiles ?? 20000,
        includeIgnored: options?.includeIgnored ?? false,
      },
      () => []
    );
  },

  async getFileSymbols(content: string, language: string): Promise<SymbolItem[]> {
    if (!content) return [];
    return callBackend("code_file_symbols", { content, language }, () => []);
  },

  async workspaceSymbols(workspacePath: string, query: string, requestId: string) {
    return invoke<[string, SymbolItem][]>("code_workspace_symbols", { workspacePath, query, requestId });
  },

  async cancelSymbols(requestId: string) {
    await invoke("code_cancel_symbols", { requestId });
  },

  async findSymbolDefinitions(
    workspacePath: string,
    symbol: string,
    currentFile?: string | null,
    qualifier?: string | null
  ): Promise<SymbolLocation[]> {
    if (!workspacePath.trim() || !symbol.trim()) return [];
    return callBackend(
      "code_find_definitions",
      { workspacePath, symbol, currentFile: currentFile ?? null, qualifier: qualifier ?? null },
      () => []
    );
  },

  async findSymbolUsages(
    workspacePath: string,
    symbol: string,
    maxResults?: number
  ): Promise<SymbolLocation[]> {
    if (!workspacePath.trim() || !symbol.trim()) return [];
    return callBackend(
      "code_find_usages",
      { workspacePath, symbol, maxResults: maxResults ?? 500 },
      () => []
    );
  },

  async detectFormatters(workspacePath: string): Promise<FormatterProbeEntry[]> {
    return callBackend("code_detect_formatters", { workspacePath }, () => []);
  },

  async formatDocument(
    workspacePath: string,
    relativePath: string,
    content: string,
    language: string,
    options?: FormatDocumentOptions
  ): Promise<FormatDocumentResult> {
    return callBackend(
      "code_format_document",
      { workspacePath, relativePath, content, language, options: options ?? null },
      () => {
        if (language === "json" || relativePath.toLowerCase().endsWith(".json")) {
          const parsed = JSON.parse(content);
          const formatted = `${JSON.stringify(parsed, null, 2)}\n`;
          return {
            formatted,
            formatter: "json (builtin)",
            changed: formatted !== content,
          };
        }
        throw new Error(t("浏览器预览模式无法调用本地代码格式化工具，请运行 pnpm tauri dev 启动桌面端。", "Browser preview mode cannot invoke local code formatters. Run `pnpm tauri dev` to start the desktop app."));
      }
    );
  },

  async computeWordDiff(
    oldText: string,
    newText: string,
    options?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<WordDiffResult> {
    const ignoreWhitespace = options?.ignoreWhitespace ?? false;
    const contextLines = options?.contextLines ?? 3;
    return callBackend(
      "code_compute_diff",
      { oldText, newText, ignoreWhitespace, contextLines },
      () => computeLocalWordDiff(oldText, newText, { ignoreWhitespace, contextLines })
    );
  },

  async gitFileHead(workspacePath: string, relativePath: string): Promise<string> {
    return callBackend("code_git_file_head", { workspacePath, relativePath }, () => {
      throw new Error(t("浏览器预览模式无法读取本地 Git HEAD 版本，请运行 pnpm tauri dev 启动 Rust 桌面端。", "Browser preview mode cannot read local Git HEAD. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async inspectDocument(content: string, language: string): Promise<DocumentInspection> {
    return callBackend("code_inspect_document", { content, language }, () => {
      const lang = language.toLowerCase();
      if (lang === "json") {
        try {
          const value = JSON.parse(content);
          return {
            language: lang,
            valid: true,
            summary: t("JSON 合法", "Valid JSON"),
            diagnostics: [],
            payload: {
              kind: "tree",
              rootType: Array.isArray(value) ? "array" : typeof value,
              nodeCount: 1,
              maxDepth: 1,
              value,
            },
          };
        } catch (err) {
          return {
            language: lang,
            valid: false,
            summary: t("JSON 语法错误", "JSON syntax error"),
            diagnostics: [
              {
                line: 1,
                col: 1,
                severity: "error",
                message: err instanceof Error ? err.message : String(err),
              },
            ],
            payload: { kind: "none" },
          };
        }
      }
      return {
        language: lang,
        valid: true,
        summary: "",
        diagnostics: [],
        payload: { kind: "none" },
      };
    });
  },

  async readHexWindow(
    workspacePath: string,
    relativePath: string,
    offset = 0,
    length = 4096
  ): Promise<HexWindowDto> {
    return callBackend(
      "code_read_hex_window",
      { workspacePath, relativePath, offset, length },
      () => {
        throw new Error(t("Hex 二进制窗口读取需在 Tauri 桌面端运行。", "Reading hex binary windows requires the Tauri desktop app."));
      }
    );
  },

  async inspectBinaryFile(
    workspacePath: string,
    relativePath: string
  ): Promise<BinaryInspectionDto> {
    return callBackend(
      "code_inspect_binary",
      { workspacePath, relativePath },
      () => {
        throw new Error(t("二进制 / 图片 / PDF / Office / ZIP 预览需在 Tauri 桌面端运行。", "Binary / image / PDF / Office / ZIP preview requires the Tauri desktop app."));
      }
    );
  },

  /* ==================== Git Pro ==================== */
  async gitStatus(workspacePath: string): Promise<GitRepoStatus | null> {
    if (!workspacePath.trim()) return null;
    if (!isTauriRuntime()) return null;
    return invoke<GitRepoStatus>("git_status", { workspacePath });
  },

  async gitDiscoverRepos(
    workspacePath: string,
    opts?: { maxDepth?: number; extraPaths?: string[]; ignoredPaths?: string[] }
  ): Promise<GitRepoSummary[]> {
    if (!workspacePath.trim()) return [];
    if (!isTauriRuntime()) return [];
    return invoke<GitRepoSummary[]>("git_discover_repos", {
      workspacePath,
      maxDepth: opts?.maxDepth ?? null,
      extraPaths: opts?.extraPaths?.length ? opts.extraPaths : null,
      ignoredPaths: opts?.ignoredPaths?.length ? opts.ignoredPaths : null,
    });
  },

  async gitResolveRepoRoot(path: string): Promise<string | null> {
    if (!path.trim()) return null;
    if (!isTauriRuntime()) return null;
    return invoke<string | null>("git_resolve_repo_root", { path });
  },

  async gitCommitGraph(workspacePath: string, limit = 40, search?: string): Promise<GraphCommitNode[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("git_commit_graph", { workspacePath, limit, search: search || null }, () => []);
  },

  async gitFileDiff(
    workspacePath: string,
    filePath: string,
    staged: boolean,
    opts?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<GitFileDiff> {
    return callBackend(
      "git_file_diff",
      {
        workspacePath,
        filePath,
        staged,
        ignoreWhitespace: opts?.ignoreWhitespace ?? false,
        contextLines: opts?.contextLines ?? 3,
      },
      () => ({
        path: filePath,
        staged,
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      })
    );
  },

  async gitShowFile(
    workspacePath: string,
    rev: string | null,
    filePath: string
  ): Promise<string | null> {
    return callBackend("git_show_file", { workspacePath, rev, filePath }, () => null);
  },

  async gitListCommandLogs(): Promise<GitCommandLogEntry[]> {
    return callBackend("git_list_command_logs", {}, () => []);
  },

  async gitClearCommandLogs(): Promise<void> {
    return callBackend("git_clear_command_logs", {}, () => undefined);
  },

  async terminalListProfiles(): Promise<TerminalProfile[]> {
    return callBackend("terminal_list_profiles", {}, () => [
      {
        id: "preview",
        label: t("浏览器预览 Shell（只读）", "Browser Preview Shell (Read-Only)"),
        program: "",
        args: [],
        icon: "shell",
        isDefault: true,
        available: false,
      },
    ]);
  },

  async terminalCreate(request: {
    profileId?: string;
    cwd?: string;
    cols?: number;
    rows?: number;
    initialCommand?: string;
    title?: string;
  }): Promise<TerminalSession> {
    return callBackend("terminal_create", { request }, () => {
      throw new Error(t("浏览器预览模式无法启动本地 PTY 终端，请运行 pnpm tauri dev 启动桌面端。", "Browser preview mode cannot start a local PTY terminal. Run `pnpm tauri dev` to start the desktop app."));
    });
  },

  async terminalAttach(id: string): Promise<{
    backlog: string;
    seq: number;
    exited: boolean;
    exitCode: number | null;
  }> {
    return callBackend("terminal_attach", { id }, () => ({
      backlog: "",
      seq: 0,
      exited: false,
      exitCode: null,
    }));
  },

  async terminalWrite(id: string, data: string): Promise<void> {
    return callBackend("terminal_write", { id, data }, () => undefined);
  },

  async terminalClear(id: string): Promise<void> {
    return callBackend("terminal_clear", { id }, () => undefined);
  },

  async terminalResize(id: string, cols: number, rows: number): Promise<void> {
    return callBackend("terminal_resize", { id, cols, rows }, () => undefined);
  },

  async terminalKill(id: string): Promise<void> {
    return callBackend("terminal_kill", { id }, () => undefined);
  },

  async gitStageFiles(workspacePath: string, filePaths: string[], force = false): Promise<GitRepoStatus> {
    return callBackend("git_stage_files", { workspacePath, filePaths, force }, () => {
      throw new Error(t("批量暂存需要桌面端 Git 支持", "Batch staging requires desktop Git support"));
    });
  },

  async gitStageFile(workspacePath: string, filePath: string, force = false): Promise<GitRepoStatus> {
    return callBackend("git_stage_file", { workspacePath, filePath, force }, () => {
      throw new Error(t("浏览器预览模式无法暂存本地文件，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot stage local files. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitUnstageFile(workspacePath: string, filePath: string): Promise<GitRepoStatus> {
    return callBackend("git_unstage_file", { workspacePath, filePath }, () => {
      throw new Error(t("浏览器预览模式无法取消暂存本地文件，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot unstage local files. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitStageHunk(
    workspacePath: string,
    filePath: string,
    hunkIndex: number,
    unstage = false,
    options?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<void> {
    return callBackend(
      unstage ? "git_unstage_hunk" : "git_stage_hunk",
      {
        workspacePath,
        filePath,
        hunkIndex,
        ignoreWhitespace: options?.ignoreWhitespace ?? false,
        contextLines: options?.contextLines ?? 3,
      },
      () => {
        throw new Error(t("浏览器预览模式无法按区块暂存变更，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot stage hunks. Run `pnpm tauri dev` to use the desktop Git engine."));
      }
    );
  },

  async gitDiscardFile(workspacePath: string, filePath: string): Promise<GitRepoStatus> {
    return callBackend("git_discard_file", { workspacePath, filePath }, () => {
      throw new Error(t("浏览器预览模式无法丢弃本地工作区修改，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot discard local changes. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitCommit(workspacePath: string, message: string, amend: boolean): Promise<string> {
    return callBackend("git_commit", { workspacePath, message, amend }, () => {
      throw new Error(t("浏览器预览模式无法创建本地 Git 提交，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot create local commits. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitCheckoutBranch(workspacePath: string, branchName: string, createNew = false): Promise<GitRepoStatus> {
    return callBackend("git_checkout_branch", { workspacePath, branchName, createNew }, () => {
      throw new Error(t("浏览器预览模式无法切换或创建 Git 分支，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot switch or create branches. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitRemoteAction(workspacePath: string, action: "fetch" | "pull" | "push"): Promise<string> {
    return callBackend("git_remote_action", { workspacePath, action }, () => {
      throw new Error(t("浏览器预览模式无法执行远端 Git 同步操作，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot run remote Git operations. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitGetConflict(workspacePath: string, filePath: string): Promise<ConflictFileDto> {
    return callBackend("git_get_conflict", { workspacePath, filePath }, () => ({
      path: filePath,
      baseText: "",
      oursText: "",
      theirsText: "",
      mergedText: "",
      hunks: [],
    }));
  },

  async gitResolveConflict(workspacePath: string, filePath: string, resolvedContent: string, expectedText: string): Promise<GitRepoStatus> {
    return callBackend("git_resolve_conflict", { workspacePath, filePath, resolvedContent, expectedText }, () => {
      throw new Error(t("浏览器预览模式无法写入并解决本地合并冲突，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot write or resolve merge conflicts. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitConflictDiagnostic(workspacePath: string, filePath: string): Promise<DiagnosticContext> {
    return callBackend("git_conflict_diagnostic", { workspacePath, filePath }, () => ({
      id: `diag-conflict-${Date.now()}`,
      source: "git_conflict",
      severity: "warning",
      title: t(`Git 合并冲突：${filePath}`, `Git merge conflict: ${filePath}`),
      summary: t("请在 Tauri 桌面端打开仓库以获取真实三方冲突片段。", "Open the repository in the Tauri desktop app to load 3-way conflict hunks."),
      createdAt: new Date().toLocaleTimeString(),
      filePath,
      metadata: {},
      rawExcerpt: "",
      suggestedPromptZh: t(`请协助分析并解决 ${filePath} 的合并冲突。`, `Please help analyze and resolve the merge conflict in ${filePath}.`),
    }));
  },

  async gitRebasePlan(workspacePath: string, ontoRef: string): Promise<RebaseTodoItem[]> {
    return callBackend("git_rebase_plan", { workspacePath, ontoRef }, () => []);
  },

  async gitRunInteractiveRebase(workspacePath: string, ontoRef: string, items: RebaseTodoItem[]): Promise<string> {
    return callBackend("git_run_interactive_rebase", { workspacePath, ontoRef, items }, () => {
      throw new Error(t("浏览器预览模式无法执行交互式 Rebase，请运行 pnpm tauri dev 启动 Tauri 桌面端 Rust Git 核心。", "Browser preview mode cannot run interactive rebase. Run `pnpm tauri dev` to use the desktop Git engine."));
    });
  },

  async gitListCheckpoints(workspacePath: string): Promise<ShadowCheckpointDto[]> {
    if (!workspacePath.trim()) return [];
    return callBackend("git_list_checkpoints", { workspacePath }, () =>
      readJson<ShadowCheckpointDto[]>(`${STORAGE_CHECKPOINTS}:${workspacePath}`, [])
    );
  },

  async gitCreateCheckpoint(workspacePath: string, label: string): Promise<ShadowCheckpointDto> {
    if (!workspacePath.trim()) {
      throw new Error(t("请先打开一个本地 Git 项目后再创建 Shadow Checkpoint 安全存档。", "Open a local Git project before creating a Shadow Checkpoint."));
    }
    return callBackend("git_create_checkpoint", { workspacePath, label }, () => {
      throw new Error(t("浏览器预览模式无法写入本地 Git Refs，请在 Tauri 桌面端中创建真实 Shadow Checkpoint。", "Browser preview mode cannot write local Git refs. Create Shadow Checkpoints in the Tauri desktop app."));
    });
  },

  async gitReviewCheckpoint(workspacePath: string, refName: string) {
    return invoke<{ version: string; files: GitFileDiff[]; reversible: string[] }>(
      "git_review_checkpoint", { workspacePath, refName }
    );
  },

  async gitUndoCheckpointReview(
    workspacePath: string, refName: string, version: string,
    target: { filePath: string; hunkIndex: number } | "all"
  ) {
    return invoke<string>("git_undo_checkpoint_review", {
      workspacePath, refName, version, restoreAll: target === "all",
      filePath: target === "all" ? null : target.filePath,
      hunkIndex: target === "all" ? null : target.hunkIndex,
    });
  },

  async gitDiffCheckpoint(workspacePath: string, refName: string): Promise<string> {
    return callBackend("git_diff_checkpoint", { workspacePath, refName }, () => "");
  },

  async gitRestoreCheckpoint(workspacePath: string, refName: string): Promise<string> {
    return callBackend("git_restore_checkpoint", { workspacePath, refName }, () => {
      throw new Error(t("恢复 Shadow Checkpoint 需在 Tauri 桌面端中执行。", "Restoring a Shadow Checkpoint requires the Tauri desktop app."));
    });
  },

  async gitDeleteCheckpoint(workspacePath: string, refName: string): Promise<void> {
    return callBackend("git_delete_checkpoint", { workspacePath, refName }, () => {
      throw new Error(t("删除安全快照需在 Tauri 桌面端中执行。", "Deleting a Shadow Checkpoint requires the Tauri desktop app."));
    });
  },

  async gitClearCheckpoints(workspacePath: string): Promise<number> {
    return callBackend("git_clear_checkpoints", { workspacePath }, () => {
      throw new Error(t("清空安全快照需在 Tauri 桌面端中执行。", "Clearing Shadow Checkpoints requires the Tauri desktop app."));
    });
  },

  async gitCommitGraphPage(
    workspacePath: string,
    opts?: {
      limit?: number;
      skip?: number;
      search?: string;
      author?: string;
      path?: string;
      branch?: string;
      allRefs?: boolean;
      since?: string;
      until?: string;
      firstParent?: boolean;
      noMerges?: boolean;
      regexSearch?: boolean;
      caseSensitive?: boolean;
    }
  ): Promise<CommitGraphPage> {
    if (!workspacePath.trim()) {
      return { commits: [], maxLanes: 0, hasMore: false };
    }
    return callBackend(
      "git_commit_graph_page",
      {
        workspacePath,
        limit: opts?.limit ?? 100,
        skip: opts?.skip ?? 0,
        search: opts?.search || null,
        author: opts?.author || null,
        path: opts?.path || null,
        branch: opts?.branch || null,
        allRefs: opts?.allRefs ?? true,
        since: opts?.since || null,
        until: opts?.until || null,
        firstParent: opts?.firstParent ?? false,
        noMerges: opts?.noMerges ?? false,
        regexSearch: opts?.regexSearch ?? false,
        caseSensitive: opts?.caseSensitive ?? false,
      },
      () => ({ commits: [], maxLanes: 0, hasMore: false })
    );
  },

  async gitCommitFiles(workspacePath: string, oid: string): Promise<CommitFileChange[]> {
    return callBackend("git_commit_files", { workspacePath, oid }, () => []);
  },

  async gitCommitFileDiff(
    workspacePath: string,
    oid: string,
    filePath: string,
    opts?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<GitFileDiff> {
    return callBackend(
      "git_commit_file_diff",
      {
        workspacePath,
        oid,
        filePath,
        ignoreWhitespace: opts?.ignoreWhitespace ?? false,
        contextLines: opts?.contextLines ?? 3,
      },
      () => ({
        path: filePath,
        staged: true,
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      })
    );
  },

  async gitCompareRefsFiles(
    workspacePath: string,
    baseRef: string,
    targetRef?: string | null
  ): Promise<CommitFileChange[]> {
    return callBackend(
      "git_compare_refs_files",
      { workspacePath, baseRef, targetRef: targetRef ?? null },
      () => []
    );
  },

  async gitCompareRefsFileDiff(
    workspacePath: string,
    baseRef: string,
    targetRef: string | null | undefined,
    filePath: string
  ): Promise<GitFileDiff> {
    return callBackend(
      "git_compare_refs_file_diff",
      { workspacePath, baseRef, targetRef: targetRef ?? null, filePath },
      () => ({
        path: filePath,
        staged: false,
        isBinary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      })
    );
  },

  async gitStageAll(workspacePath: string): Promise<GitRepoStatus> {
    return callBackend("git_stage_all", { workspacePath }, () => {
      throw new Error(t("此操作需在 Tauri 桌面端中执行。", "This action requires the Tauri desktop app."));
    });
  },

  async gitUnstageAll(workspacePath: string): Promise<GitRepoStatus> {
    return callBackend("git_unstage_all", { workspacePath }, () => {
      throw new Error(t("此操作需在 Tauri 桌面端中执行。", "This action requires the Tauri desktop app."));
    });
  },

  async gitStageLines(
    workspacePath: string,
    filePath: string,
    hunkIndex: number,
    lineIndices: number[],
    unstage = false,
    options?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<void> {
    return callBackend(
      unstage ? "git_unstage_lines" : "git_stage_lines",
      {
        workspacePath,
        filePath,
        hunkIndex,
        lineIndices,
        ignoreWhitespace: options?.ignoreWhitespace ?? false,
        contextLines: options?.contextLines ?? 3,
      },
      () => {
        throw new Error(t("按行暂存/取消暂存需在 Tauri 桌面端中执行。", "Staging or unstaging lines requires the Tauri desktop app."));
      }
    );
  },

  async gitDiscardHunk(
    workspacePath: string,
    filePath: string,
    hunkIndex: number,
    options?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<void> {
    return callBackend(
      "git_discard_hunk",
      {
        workspacePath,
        filePath,
        hunkIndex,
        ignoreWhitespace: options?.ignoreWhitespace ?? false,
        contextLines: options?.contextLines ?? 3,
      },
      () => {
        throw new Error(t("丢弃区块修改需在 Tauri 桌面端中执行。", "Discarding hunk changes requires the Tauri desktop app."));
      }
    );
  },

  async gitDiscardLines(
    workspacePath: string,
    filePath: string,
    hunkIndex: number,
    lineIndices: number[],
    options?: { ignoreWhitespace?: boolean; contextLines?: number }
  ): Promise<void> {
    return callBackend(
      "git_discard_lines",
      {
        workspacePath,
        filePath,
        hunkIndex,
        lineIndices,
        ignoreWhitespace: options?.ignoreWhitespace ?? false,
        contextLines: options?.contextLines ?? 3,
      },
      () => {
        throw new Error(t("按差异块还原修改需在 Tauri 桌面端中执行。", "Discarding selected lines requires the Tauri desktop app."));
      }
    );
  },

  async gitCreateBranch(
    workspacePath: string,
    branchName: string,
    startPoint?: string | null,
    checkout = true
  ): Promise<GitRepoStatus> {
    return callBackend(
      "git_create_branch",
      { workspacePath, branchName, startPoint: startPoint ?? null, checkout },
      () => {
        throw new Error(t("创建分支需在 Tauri 桌面端中执行。", "Creating a branch requires the Tauri desktop app."));
      }
    );
  },

  async gitCheckoutDetached(workspacePath: string, target: string): Promise<GitRepoStatus> {
    return callBackend("git_checkout_detached", { workspacePath, target }, () => {
      throw new Error(t("检出提交需在 Tauri 桌面端中执行。", "Checking out a commit requires the Tauri desktop app."));
    });
  },

  async gitCheckoutRemoteBranch(
    workspacePath: string,
    remoteBranch: string,
    localName?: string | null
  ): Promise<GitRepoStatus> {
    return callBackend(
      "git_checkout_remote_branch",
      { workspacePath, remoteBranch, localName: localName ?? null },
      () => {
        throw new Error(t("检出远程分支需在 Tauri 桌面端中执行。", "Checking out a remote branch requires the Tauri desktop app."));
      }
    );
  },

  async gitDeleteBranch(
    workspacePath: string,
    branchName: string,
    force = false
  ): Promise<GitRepoStatus> {
    return callBackend("git_delete_branch", { workspacePath, branchName, force }, () => {
      throw new Error(t("删除分支需在 Tauri 桌面端中执行。", "Deleting a branch requires the Tauri desktop app."));
    });
  },

  async gitRenameBranch(
    workspacePath: string,
    oldName: string,
    newName: string
  ): Promise<GitRepoStatus> {
    return callBackend("git_rename_branch", { workspacePath, oldName, newName }, () => {
      throw new Error(t("重命名分支需在 Tauri 桌面端中执行。", "Renaming a branch requires the Tauri desktop app."));
    });
  },

  async gitMergeBranch(workspacePath: string, branchName: string): Promise<GitOperationOutcome> {
    return callBackend("git_merge_branch", { workspacePath, branchName }, () => {
      throw new Error(t("合并分支需在 Tauri 桌面端中执行。", "Merging a branch requires the Tauri desktop app."));
    });
  },

  async gitRebaseOntoBranch(
    workspacePath: string,
    upstreamRef: string
  ): Promise<GitOperationOutcome> {
    return callBackend("git_rebase_onto_branch", { workspacePath, upstreamRef }, () => {
      throw new Error(t("变基分支需在 Tauri 桌面端中执行。", "Rebasing a branch requires the Tauri desktop app."));
    });
  },

  async gitCherryPick(workspacePath: string, oid: string): Promise<GitOperationOutcome> {
    return callBackend("git_cherry_pick", { workspacePath, oid }, () => {
      throw new Error(t("Cherry-Pick 需在 Tauri 桌面端中执行。", "Cherry-pick requires the Tauri desktop app."));
    });
  },

  async gitRevertCommit(workspacePath: string, oid: string): Promise<GitOperationOutcome> {
    return callBackend("git_revert_commit", { workspacePath, oid }, () => {
      throw new Error(t("Revert 提交需在 Tauri 桌面端中执行。", "Reverting a commit requires the Tauri desktop app."));
    });
  },

  async gitResetTo(
    workspacePath: string,
    target: string,
    mode: "soft" | "mixed" | "hard"
  ): Promise<GitRepoStatus> {
    return callBackend("git_reset_to", { workspacePath, target, mode }, () => {
      throw new Error(t("Reset 分支需在 Tauri 桌面端中执行。", "Resetting a branch requires the Tauri desktop app."));
    });
  },

  async gitContinueOperation(workspacePath: string): Promise<GitOperationOutcome> {
    return callBackend("git_continue_operation", { workspacePath }, () => {
      throw new Error(t("继续操作需在 Tauri 桌面端中执行。", "Continuing operation requires the Tauri desktop app."));
    });
  },

  async gitAbortOperation(workspacePath: string): Promise<string> {
    return callBackend("git_abort_operation", { workspacePath }, () => {
      throw new Error(t("中止操作需在 Tauri 桌面端中执行。", "Aborting operation requires the Tauri desktop app."));
    });
  },

  async gitRebaseSkip(workspacePath: string): Promise<GitOperationOutcome> {
    return callBackend("git_rebase_skip", { workspacePath }, () => {
      throw new Error(t("跳过变基提交需在 Tauri 桌面端中执行。", "Skipping a rebase commit requires the Tauri desktop app."));
    });
  },

  async gitCreateTag(
    workspacePath: string,
    name: string,
    target?: string | null,
    message?: string | null
  ): Promise<GitRepoStatus> {
    return callBackend(
      "git_create_tag",
      { workspacePath, name, target: target ?? null, message: message ?? null },
      () => {
        throw new Error(t("创建标签需在 Tauri 桌面端中执行。", "Creating a tag requires the Tauri desktop app."));
      }
    );
  },

  async gitDeleteTag(workspacePath: string, name: string): Promise<GitRepoStatus> {
    return callBackend("git_delete_tag", { workspacePath, name }, () => {
      throw new Error(t("删除标签需在 Tauri 桌面端中执行。", "Deleting a tag requires the Tauri desktop app."));
    });
  },

  async gitRemoteActionV2(
    workspacePath: string,
    opts: {
      action: "fetch" | "pull" | "push";
      remote?: string | null;
      branch?: string | null;
      rebase?: boolean;
      forceWithLease?: boolean;
      setUpstream?: boolean;
    }
  ): Promise<string> {
    return callBackend(
      "git_remote_action_v2",
      {
        workspacePath,
        action: opts.action,
        remote: opts.remote ?? null,
        branch: opts.branch ?? null,
        rebase: opts.rebase ?? false,
        forceWithLease: opts.forceWithLease ?? false,
        setUpstream: opts.setUpstream ?? false,
      },
      () => {
        throw new Error(t("远端 Git 同步操作需在 Tauri 桌面端中执行。", "Remote Git sync requires the Tauri desktop app."));
      }
    );
  },

  async gitStashPush(
    workspacePath: string,
    message?: string | null,
    includeUntracked = true
  ): Promise<GitRepoStatus> {
    return callBackend(
      "git_stash_push",
      { workspacePath, message: message ?? null, includeUntracked },
      () => {
        throw new Error(t("创建 Stash 需在 Tauri 桌面端中执行。", "Creating a stash requires the Tauri desktop app."));
      }
    );
  },

  async gitStashApply(workspacePath: string, index: number): Promise<GitRepoStatus> {
    return callBackend("git_stash_apply", { workspacePath, index }, () => {
      throw new Error(t("应用 Stash 需在 Tauri 桌面端中执行。", "Applying a stash requires the Tauri desktop app."));
    });
  },

  async gitStashPop(workspacePath: string, index: number): Promise<GitRepoStatus> {
    return callBackend("git_stash_pop", { workspacePath, index }, () => {
      throw new Error(t("弹出 Stash 需在 Tauri 桌面端中执行。", "Popping a stash requires the Tauri desktop app."));
    });
  },

  async gitStashDrop(workspacePath: string, index: number): Promise<GitRepoStatus> {
    return callBackend("git_stash_drop", { workspacePath, index }, () => {
      throw new Error(t("删除 Stash 需在 Tauri 桌面端中执行。", "Dropping a stash requires the Tauri desktop app."));
    });
  },

  async gitStashFiles(workspacePath: string, index: number): Promise<CommitFileChange[]> {
    return callBackend("git_stash_files", { workspacePath, index }, () => []);
  },

  async gitStashFileDiff(
    workspacePath: string,
    index: number,
    filePath: string
  ): Promise<GitFileDiff> {
    return callBackend("git_stash_file_diff", { workspacePath, index, filePath }, () => ({
      path: filePath,
      staged: false,
      isBinary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
    }));
  },

  async gitStashBranch(
    workspacePath: string,
    index: number,
    branchName: string
  ): Promise<GitRepoStatus> {
    return callBackend("git_stash_branch", { workspacePath, index, branchName }, () => {
      throw new Error(t("从 Stash 创建分支需在 Tauri 桌面端中执行。", "Creating a branch from stash requires the Tauri desktop app."));
    });
  },

  async gitCreateChangelist(workspacePath: string, title: string): Promise<GitRepoStatus> {
    return callBackend("git_create_changelist", { workspacePath, title }, () => {
      throw new Error(t("创建变更集需在 Tauri 桌面端中执行。", "Creating a changelist requires the Tauri desktop app."));
    });
  },

  async gitRenameChangelist(
    workspacePath: string,
    id: string,
    newTitle: string
  ): Promise<GitRepoStatus> {
    return callBackend("git_rename_changelist", { workspacePath, id, newTitle }, () => {
      throw new Error(t("重命名变更集需在 Tauri 桌面端中执行。", "Renaming a changelist requires the Tauri desktop app."));
    });
  },

  async gitDeleteChangelist(workspacePath: string, id: string): Promise<GitRepoStatus> {
    return callBackend("git_delete_changelist", { workspacePath, id }, () => {
      throw new Error(t("删除变更集需在 Tauri 桌面端中执行。", "Deleting a changelist requires the Tauri desktop app."));
    });
  },

  async gitMoveFileChangelist(
    workspacePath: string,
    filePath: string,
    targetId: string
  ): Promise<GitRepoStatus> {
    return callBackend("git_move_file_changelist", { workspacePath, filePath, targetId }, () => {
      throw new Error(t("移动文件到变更集需在 Tauri 桌面端中执行。", "Moving files to a changelist requires the Tauri desktop app."));
    });
  },

  async gitCommitChangelist(
    workspacePath: string,
    changelistId: string,
    message: string
  ): Promise<string> {
    return callBackend("git_commit_changelist", { workspacePath, changelistId, message }, () => {
      throw new Error(t("提交变更集需在 Tauri 桌面端中执行。", "Committing a changelist requires the Tauri desktop app."));
    });
  },

  async gitFileHistory(
    workspacePath: string,
    filePath: string,
    limit = 80
  ): Promise<FileHistoryEntry[]> {
    return callBackend("git_file_history", { workspacePath, filePath, limit }, () => []);
  },

  async gitBlameFile(
    workspacePath: string,
    filePath: string,
    rev?: string | null
  ): Promise<BlameLine[]> {
    return callBackend("git_blame_file", { workspacePath, filePath, rev: rev ?? null }, () => []);
  },

  async gitListReflog(workspacePath: string, limit = 60): Promise<ReflogEntry[]> {
    return callBackend("git_list_reflog", { workspacePath, limit }, () => []);
  },

  async gitGenerateCommitMessage(workspacePath: string): Promise<GeneratedCommitMessage> {
    return callBackend("git_generate_commit_message", { workspacePath }, () => {
      throw new Error(t("AI 生成提交说明需在 Tauri 桌面端中执行。", "Generating AI commit messages requires the Tauri desktop app."));
    });
  },

  async gitInitRepo(workspacePath: string, defaultBranch?: string): Promise<GitRepoStatus> {
    return callBackend(
      "git_init_repo",
      { workspacePath, defaultBranch: defaultBranch ?? null },
      () => {
        throw new Error(t("初始化本地 Git 仓库需在 Tauri 桌面端中执行。", "Initializing a Git repository requires the Tauri desktop app."));
      }
    );
  },

  async gitListWorktrees(workspacePath: string): Promise<GitWorktreeEntry[]> {
    return callBackend("git_list_worktrees", { workspacePath }, () => []);
  },

  async gitAddWorktree(
    workspacePath: string,
    targetPath: string,
    opts?: { createBranch?: string | null; baseRef?: string | null; detach?: boolean }
  ): Promise<GitWorktreeEntry[]> {
    return callBackend(
      "git_add_worktree",
      {
        workspacePath,
        targetPath,
        createBranch: opts?.createBranch ?? null,
        baseRef: opts?.baseRef ?? null,
        detach: opts?.detach ?? false,
      },
      () => {
        throw new Error(t("创建 Worktree 需在 Tauri 桌面端中执行。", "Creating a worktree requires the Tauri desktop app."));
      }
    );
  },

  async gitRemoveWorktree(
    workspacePath: string,
    targetPath: string,
    force = false
  ): Promise<GitWorktreeEntry[]> {
    return callBackend("git_remove_worktree", { workspacePath, targetPath, force }, () => {
      throw new Error(t("移除 Worktree 需在 Tauri 桌面端中执行。", "Removing a worktree requires the Tauri desktop app."));
    });
  },

  async gitToggleWorktreeLock(
    workspacePath: string,
    targetPath: string,
    lock: boolean,
    reason?: string | null
  ): Promise<GitWorktreeEntry[]> {
    return callBackend(
      "git_toggle_worktree_lock",
      { workspacePath, targetPath, lock, reason: reason ?? null },
      () => {
        throw new Error(t("锁定/解锁 Worktree 需在 Tauri 桌面端中执行。", "Locking/unlocking a worktree requires the Tauri desktop app."));
      }
    );
  },

  async gitPruneWorktrees(workspacePath: string): Promise<string> {
    return callBackend("git_prune_worktrees", { workspacePath }, () => "");
  },

  async gitAddRemote(workspacePath: string, name: string, url: string): Promise<GitRepoStatus> {
    return callBackend("git_add_remote", { workspacePath, name, url }, () => {
      throw new Error(t("添加远端仓库需在 Tauri 桌面端中执行。", "Adding a remote requires the Tauri desktop app."));
    });
  },

  async gitSetRemoteUrl(workspacePath: string, name: string, url: string): Promise<GitRepoStatus> {
    return callBackend("git_set_remote_url", { workspacePath, name, url }, () => {
      throw new Error(t("修改远端地址需在 Tauri 桌面端中执行。", "Updating a remote URL requires the Tauri desktop app."));
    });
  },

  async gitRenameRemote(
    workspacePath: string,
    oldName: string,
    newName: string
  ): Promise<GitRepoStatus> {
    return callBackend("git_rename_remote", { workspacePath, oldName, newName }, () => {
      throw new Error(t("重命名远端需在 Tauri 桌面端中执行。", "Renaming a remote requires the Tauri desktop app."));
    });
  },

  async gitRemoveRemote(workspacePath: string, name: string): Promise<GitRepoStatus> {
    return callBackend("git_remove_remote", { workspacePath, name }, () => {
      throw new Error(t("移除远端需在 Tauri 桌面端中执行。", "Removing a remote requires the Tauri desktop app."));
    });
  },

  async gitDeleteRemoteBranch(
    workspacePath: string,
    remote: string,
    branch: string
  ): Promise<string> {
    return callBackend("git_delete_remote_branch", { workspacePath, remote, branch }, () => {
      throw new Error(t("删除远程分支需在 Tauri 桌面端中执行。", "Deleting a remote branch requires the Tauri desktop app."));
    });
  },

  async gitPushTag(
    workspacePath: string,
    remote?: string | null,
    tagName?: string | null
  ): Promise<string> {
    return callBackend(
      "git_push_tag",
      { workspacePath, remote: remote ?? null, tagName: tagName ?? null },
      () => {
        throw new Error(t("推送标签需在 Tauri 桌面端中执行。", "Pushing tags requires the Tauri desktop app."));
      }
    );
  },

  async gitPushUpToCommit(
    workspacePath: string,
    oid: string,
    remote?: string | null,
    forceWithLease = false
  ): Promise<string> {
    return callBackend(
      "git_push_up_to_commit",
      { workspacePath, oid, remote: remote ?? null, forceWithLease },
      () => {
        throw new Error(t("推送至指定提交需在 Tauri 桌面端中执行。", "Pushing up to a commit requires the Tauri desktop app."));
      }
    );
  },

  async gitUncommitHead(workspacePath: string): Promise<string> {
    return callBackend("git_uncommit_head", { workspacePath }, () => {
      throw new Error(t("撤回最近提交需在 Tauri 桌面端中执行。", "Undoing the last commit requires the Tauri desktop app."));
    });
  },

  async gitRewordCommit(
    workspacePath: string,
    oid: string,
    newMessage: string
  ): Promise<GitOperationOutcome> {
    return callBackend("git_reword_commit", { workspacePath, oid, newMessage }, () => {
      throw new Error(t("改写提交说明需在 Tauri 桌面端中执行。", "Rewording a commit requires the Tauri desktop app."));
    });
  },

  async gitDropCommits(workspacePath: string, oids: string[]): Promise<GitOperationOutcome> {
    return callBackend("git_drop_commits", { workspacePath, oids }, () => {
      throw new Error(t("丢弃提交需在 Tauri 桌面端中执行。", "Dropping commits requires the Tauri desktop app."));
    });
  },

  async gitSquashCommits(
    workspacePath: string,
    oids: string[],
    combinedMessage: string
  ): Promise<GitOperationOutcome> {
    return callBackend("git_squash_commits", { workspacePath, oids, combinedMessage }, () => {
      throw new Error(t("合并提交 Squash 需在 Tauri 桌面端中执行。", "Squashing commits requires the Tauri desktop app."));
    });
  },

  async gitCommitFixup(
    workspacePath: string,
    targetOid: string,
    squashMode = false
  ): Promise<string> {
    return callBackend("git_commit_fixup", { workspacePath, targetOid, squashMode }, () => {
      throw new Error(t("创建 Fixup/Squash 提交需在 Tauri 桌面端中执行。", "Creating a fixup/squash commit requires the Tauri desktop app."));
    });
  },

  async gitListMergedBranches(workspacePath: string): Promise<string[]> {
    return callBackend("git_list_merged_branches", { workspacePath }, () => []);
  },

  async gitStashPushPaths(
    workspacePath: string,
    paths: string[],
    message?: string | null,
    includeUntracked = true
  ): Promise<GitRepoStatus> {
    return callBackend(
      "git_stash_push_paths",
      { workspacePath, paths, message: message ?? null, includeUntracked },
      () => {
        throw new Error(t("贮藏选中文件需在 Tauri 桌面端中执行。", "Stashing selected files requires the Tauri desktop app."));
      }
    );
  },

  async gitClearStashes(workspacePath: string): Promise<GitRepoStatus> {
    return callBackend("git_clear_stashes", { workspacePath }, () => {
      throw new Error(t("清空贮藏栈需在 Tauri 桌面端中执行。", "Clearing all stashes requires the Tauri desktop app."));
    });
  },

  async gitAcceptConflictSide(
    workspacePath: string,
    filePath: string,
    theirs: boolean
  ): Promise<GitRepoStatus> {
    return callBackend("git_accept_conflict_side", { workspacePath, filePath, theirs }, () => {
      throw new Error(t("解决冲突需在 Tauri 桌面端中执行。", "Resolving conflicts requires the Tauri desktop app."));
    });
  },

  async gitExportCommitPatch(workspacePath: string, oid: string): Promise<string> {
    return callBackend("git_export_commit_patch", { workspacePath, oid }, () => "");
  },

  async gitExportWorkingPatch(workspacePath: string, staged: boolean): Promise<string> {
    return callBackend("git_export_working_patch", { workspacePath, staged }, () => "");
  },

  async gitApplyPatch(
    workspacePath: string,
    patchText: string,
    checkOnly = false,
    cached = false
  ): Promise<GitPatchApplyResult> {
    return callBackend("git_apply_patch", { workspacePath, patchText, checkOnly, cached }, () => {
      throw new Error(t("应用 Patch 需在 Tauri 桌面端中执行。", "Applying a patch requires the Tauri desktop app."));
    });
  },

  async gitAddIgnoreRule(
    workspacePath: string,
    pattern: string,
    localExclude = false
  ): Promise<string> {
    return callBackend("git_add_ignore_rule", { workspacePath, pattern, localExclude }, () => {
      throw new Error(t("写入忽略规则需在 Tauri 桌面端中执行。", "Adding ignore rules requires the Tauri desktop app."));
    });
  },

  async gitGetRepoConfig(workspacePath: string): Promise<GitRepoConfigSnapshot> {
    return callBackend("git_get_repo_config", { workspacePath }, () => ({}));
  },

  async gitSetRepoConfig(
    workspacePath: string,
    key: string,
    value: string
  ): Promise<GitRepoConfigSnapshot> {
    return callBackend("git_set_repo_config", { workspacePath, key, value }, () => {
      throw new Error(t("修改 Git 配置需在 Tauri 桌面端中执行。", "Updating Git config requires the Tauri desktop app."));
    });
  },

  /* ==================== API Lab (100% Real Persistence & Real Browser fetch) ==================== */
  async httpLoadCollections(workspacePath: string): Promise<HttpCollectionsBundle> {
    lastHttpWorkspaceKey = workspacePath;
    const bundle = await callBackend<HttpCollectionsBundle>("http_load_collections", { workspacePath }, () => ({
      requests: loadLocalHttpRequests(workspacePath),
      environments: loadLocalHttpEnvs(workspacePath),
      history: loadLocalHttpHistory(workspacePath),
    }));
    // 桌面端的本地环境修改优先于仓库中共享的默认配置。
    const local=readJson<EnvironmentProfile[]>(httpEnvsKey(workspacePath), []);
    return local.length ? {...bundle,environments:local} : bundle;
  },

  async httpSaveRequest(workspacePath: string, spec: HttpRequestSpec): Promise<HttpRequestSpec> {
    lastHttpWorkspaceKey = workspacePath;
    const normalized: HttpRequestSpec = {
      ...spec,
      id: spec.id.trim() || `req-${Date.now()}`,
    };
    return callBackend("http_save_request", { workspacePath, spec: normalized }, () => {
      const current = loadLocalHttpRequests(workspacePath);
      const exists = current.some((r) => r.id === normalized.id);
      const next = exists
        ? current.map((r) => (r.id === normalized.id ? normalized : r))
        : [...current, normalized];
      writeJson(httpRequestsKey(workspacePath), next);
      return normalized;
    });
  },

  async httpDeleteRequest(workspacePath: string, requestId: string): Promise<HttpRequestSpec[]> {
    lastHttpWorkspaceKey = workspacePath;
    if (isTauriRuntime()) {
      try {
        return await invoke<HttpRequestSpec[]>("http_delete_request", { workspacePath, requestId });
      } catch {
        const bundle = await invoke<HttpCollectionsBundle>("http_load_collections", { workspacePath }).catch(() => ({
          requests: loadLocalHttpRequests(workspacePath),
          environments: [],
          history: [],
        }));
        const next = bundle.requests.filter((r) => r.id !== requestId);
        writeJson(httpRequestsKey(workspacePath), next);
        return next;
      }
    }
    const next = loadLocalHttpRequests(workspacePath).filter((r) => r.id !== requestId);
    writeJson(httpRequestsKey(workspacePath), next);
    return next;
  },

  async httpSaveEnvironments(
    workspacePath: string,
    environments: EnvironmentProfile[]
  ): Promise<EnvironmentProfile[]> {
    lastHttpWorkspaceKey = workspacePath;
    const cleaned = environments
      .map((e) => ({
        name: e.name.trim(),
        variables: { ...(e.variables ?? {}) },
      }))
      .filter((e) => e.name.length > 0);
    const next: EnvironmentProfile[] = cleaned.length > 0 ? cleaned : [{ name: "dev", variables: {} }];

    localStorage.setItem(httpEnvsKey(workspacePath),JSON.stringify(next));
    return next;
  },

  async httpClearHistory(workspacePath: string): Promise<void> {
    lastHttpWorkspaceKey = workspacePath;
    if (isTauriRuntime()) return invoke<void>("http_clear_history", { workspacePath });
    writeJson(httpHistoryKey(workspacePath), []);
  },

  async httpExecuteRequest(
    spec: HttpRequestSpec,
    env: EnvironmentProfile,
    workspacePath?: string
  ): Promise<HttpResponseSnapshot> {
    if (workspacePath !== undefined) {
      lastHttpWorkspaceKey = workspacePath;
    }
    return callBackend("http_execute_request", { spec, env, workspacePath: workspacePath ?? lastHttpWorkspaceKey }, () =>
      executeBrowserHttpRequest(spec, env, workspacePath ?? lastHttpWorkspaceKey)
    );
  },

  async httpDiscoverRoutes(workspacePath: string): Promise<DiscoveredRoute[] | { routes:DiscoveredRoute[]; stats:import("@/types/riffwave").ScanStats }> {
    if (!workspacePath.trim()) return [];
    return callBackend("http_discover_routes", { workspacePath }, () => []);
  },

  /* ==================== Deploy & Ops (100% Real Persistence, Zero Fake Telemetry) ==================== */
  async opsListHosts(): Promise<HostProfileDto[]> {
    return callBackend("ops_list_hosts", {}, () => loadLocalOpsHosts());
  },

  async opsSaveHost(host: HostProfileDto): Promise<HostProfileDto[]> {
    const normalized: HostProfileDto = {
      ...host,
      id: host.id.trim() || `host-${Date.now()}`,
    };
    return callBackend("ops_save_host", { host: normalized }, () => {
      const current = loadLocalOpsHosts();
      const exists = current.some((h) => h.id === normalized.id);
      const next = exists
        ? current.map((h) => (h.id === normalized.id ? normalized : h))
        : [...current, normalized];
      saveLocalOpsHosts(next);
      return next;
    });
  },

  async opsDeleteHost(hostId: string): Promise<HostProfileDto[]> {
    return callBackend("ops_delete_host", { hostId }, () => {
      const next = loadLocalOpsHosts().filter((h) => h.id !== hostId);
      saveLocalOpsHosts(next);
      return next;
    });
  },

  async opsTestConnection(hostId: string): Promise<ConnectionTestResultDto> {
    return callBackend("ops_test_connection", { hostId }, () => {
      throw new Error(t("SSH 连接测试需在 Tauri 桌面端运行（pnpm tauri dev）。", "SSH connection testing requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsProbeSshAgent(): Promise<AgentStatusDto> {
    return callBackend("ops_probe_ssh_agent", {}, () => ({
      available: false,
      location: "SSH Agent",
      keys: [],
      error: t("SSH Agent 探测需在 Tauri 桌面端运行（pnpm tauri dev）。", "SSH Agent probing requires the Tauri desktop app (pnpm tauri dev)."),
    }));
  },

  async opsTrustHostKey(
    host: string,
    port: number,
    opensshKey: string,
    hostId?: string
  ): Promise<void> {
    return callBackend(
      "ops_trust_host_key",
      { host, port, opensshKey, hostId: hostId ?? null },
      () => undefined
    );
  },

  async opsListKnownHosts(): Promise<KnownHostEntryDto[]> {
    return callBackend("ops_list_known_hosts", {}, () => []);
  },

  async opsRemoveKnownHost(host: string, port: number): Promise<boolean> {
    return callBackend("ops_remove_known_host", { host, port }, () => false);
  },

  async opsImportSshConfigPreview(): Promise<ImportedSshHostDto[]> {
    return callBackend("ops_import_ssh_config_preview", {}, () => []);
  },

  async opsImportSshConfigApply(
    aliases: string[],
    targetGroup?: string
  ): Promise<HostProfileDto[]> {
    return callBackend(
      "ops_import_ssh_config_apply",
      { aliases, targetGroup: targetGroup ?? null },
      () => loadLocalOpsHosts()
    );
  },

  async opsShellOpen(
    hostId: string,
    cols = 100,
    rows = 28
  ): Promise<SshShellSessionDto> {
    return callBackend("ops_shell_open", { hostId, cols, rows }, () => {
      throw new Error(t("交互式 SSH PTY 终端需在 Tauri 桌面端运行（pnpm tauri dev）。", "Interactive SSH PTY terminal requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsShellAttach(sessionId: string): Promise<SshShellAttachSnapshotDto> {
    return callBackend("ops_shell_attach", { sessionId }, () => ({
      backlog: "",
      seq: 0,
      exited: true,
      exitCode: null,
      cwd: null,
    }));
  },

  async opsShellWrite(sessionId: string, data: string): Promise<void> {
    return callBackend("ops_shell_write", { sessionId, data }, () => undefined);
  },

  async opsShellSyncCd(sessionId: string, path: string, force = false): Promise<boolean> {
    return callBackend("ops_shell_sync_cd", { sessionId, path, force }, () => false);
  },

  async opsShellResize(sessionId: string, cols: number, rows: number): Promise<void> {
    return callBackend("ops_shell_resize", { sessionId, cols, rows }, () => undefined);
  },

  async opsShellClear(sessionId: string): Promise<void> {
    return callBackend("ops_shell_clear", { sessionId }, () => undefined);
  },

  async opsShellClose(sessionId: string): Promise<void> {
    return callBackend("ops_shell_close", { sessionId }, () => undefined);
  },

  async opsFetchMetrics(hostId: string): Promise<HostMetricsDto | null> {
    return callBackend("ops_fetch_metrics", { hostId }, () => null);
  },

  async opsFetchContainerStats(
    hostId: string
  ): Promise<Record<string, { cpuPercent: string; memUsage: string }>> {
    return callBackend("ops_fetch_container_stats", { hostId }, () => ({}));
  },

  async opsListProcesses(hostId: string): Promise<RemoteProcessDto[]> {
    return callBackend("ops_list_processes", { hostId }, () => []);
  },

  async opsKillProcess(hostId: string, pid: number, force = false): Promise<void> {
    return callBackend("ops_kill_process", { hostId, pid, force }, () => {
      throw new Error(t("结束远程进程需在 Tauri 桌面端运行（pnpm tauri dev）。", "Killing remote processes requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsContainerAction(
    hostId: string,
    containerName: string,
    action: "restart" | "start" | "stop"
  ): Promise<string> {
    return callBackend("ops_container_action", { hostId, containerName, action }, () => {
      throw new Error(t("操作远程 Docker 容器需在 Tauri 桌面端运行（pnpm tauri dev）。", "Managing remote Docker containers requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsExecSsh(hostId: string, command: string): Promise<SshExecResult> {
    return callBackend("ops_exec_ssh", { hostId, command }, () => {
      throw new Error(t("纯 Rust russh SSH 终端需要 Tauri 桌面端运行时，请运行 pnpm tauri dev。", "Rust russh SSH requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsTailLogs(
    hostId: string,
    service: string,
    lines = 200,
    opts?: { since?: string; filter?: string }
  ): Promise<LogStreamLine[]> {
    return callBackend(
      "ops_tail_logs",
      {
        hostId,
        service,
        lines,
        since: opts?.since || null,
        filter: opts?.filter || null,
      },
      () => []
    );
  },

  async opsDiscoverLogSources(hostId: string): Promise<DiscoveredLogSourcesDto> {
    return callBackend("ops_discover_log_sources", { hostId }, () => ({
      systemdUnits: [],
      logFiles: [],
    }));
  },

  async opsLogToDiagnostic(hostName: string, service: string, excerpt: string): Promise<DiagnosticContext> {
    return callBackend("ops_log_to_diagnostic", { hostName, service, excerpt }, () => ({
      id: `diag-ops-${Date.now()}`,
      source: "ops_log_error",
      severity: "critical",
      title: t(`服务器线上报错：${hostName} / ${service}`, `Server error: ${hostName} / ${service}`),
      summary: t(`已捕获 ${service} 服务报错日志。`, `Captured error logs from ${service}.`),
      createdAt: new Date().toLocaleTimeString(),
      metadata: { server: hostName, service },
      rawExcerpt: excerpt,
      suggestedPromptZh: t(
        `生产服务器 ${hostName} 的 ${service} 服务出现如下报错日志，请分析根因并给出修复方案：\n\n${excerpt}`,
        `Service ${service} on server ${hostName} produced the following error logs. Please analyze the root cause and suggest a fix:\n\n${excerpt}`
      ),
    }));
  },

  async opsListRemoteDir(hostId: string, remotePath: string): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_list", { hostId, remotePath }, () => []);
  },

  async opsSftpMkdir(hostId: string, remotePath: string): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_mkdir", { hostId, remotePath }, () => {
      throw new Error(t("纯 Rust russh-sftp 创建远程目录需要 Tauri 桌面端运行时，请运行 pnpm tauri dev。", "Creating remote directories via SFTP requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpTouch(hostId: string, remotePath: string): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_touch", { hostId, remotePath }, () => {
      throw new Error(t("创建远程文件需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Creating remote files requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpDelete(
    hostId: string,
    remotePath: string,
    recursive: boolean
  ): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_delete", { hostId, remotePath, recursive }, () => {
      throw new Error(t("删除远程路径需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Deleting remote paths requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpRename(
    hostId: string,
    oldPath: string,
    newPath: string
  ): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_rename", { hostId, oldPath, newPath }, () => {
      throw new Error(t("重命名远程路径需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Renaming remote paths requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpChmod(
    hostId: string,
    remotePath: string,
    mode: number
  ): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_chmod", { hostId, remotePath, mode }, () => {
      throw new Error(t("修改远程文件权限需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Changing remote file permissions requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpPreviewFile(hostId: string, remotePath: string): Promise<RemoteFilePreviewDto> {
    return callBackend("ops_sftp_preview_file", { hostId, remotePath }, () => {
      throw new Error(t("预览远程文件需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Previewing remote files requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpReadText(hostId: string, remotePath: string): Promise<string> {
    return callBackend("ops_sftp_read_text", { hostId, remotePath }, () => {
      throw new Error(t("读取远程文本文件需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Reading remote text files requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpWriteText(
    hostId: string,
    remotePath: string,
    content: string
  ): Promise<number> {
    return callBackend("ops_sftp_write_text", { hostId, remotePath, content }, () => {
      throw new Error(t("保存远程文本文件需要 Tauri 桌面端运行时（pnpm tauri dev）。", "Saving remote text files requires the Tauri desktop runtime (pnpm tauri dev)."));
    });
  },

  async opsSftpUpload(
    hostId: string,
    workspacePath: string,
    localRelativePath: string,
    remotePath: string,
    transferId?: string
  ): Promise<TransferSummary> {
    return callBackend(
      "ops_sftp_upload",
      { hostId, workspacePath, localRelativePath, remotePath, transferId: transferId ?? null },
      () => {
        throw new Error(t("纯 Rust russh-sftp 文件上传需要 Tauri 桌面端运行时，请运行 pnpm tauri dev。", "SFTP upload requires the Tauri desktop runtime (pnpm tauri dev)."));
      }
    );
  },

  async opsSftpDownload(
    hostId: string,
    remotePath: string,
    workspacePath: string,
    localRelativePath: string,
    transferId?: string
  ): Promise<TransferSummary> {
    return callBackend(
      "ops_sftp_download",
      { hostId, remotePath, workspacePath, localRelativePath, transferId: transferId ?? null },
      () => {
        throw new Error(t("纯 Rust russh-sftp 文件下载需要 Tauri 桌面端运行时，请运行 pnpm tauri dev。", "SFTP download requires the Tauri desktop runtime (pnpm tauri dev)."));
      }
    );
  },

  async opsSftpCancelTransfer(transferId: string): Promise<boolean> {
    return callBackend("ops_sftp_cancel_transfer", { transferId }, () => false);
  },

  async opsSftpToggleBookmark(hostId: string, remotePath: string): Promise<string[]> {
    return callBackend("ops_sftp_toggle_bookmark", { hostId, remotePath }, () => []);
  },

  async opsTunnelList(hostId: string): Promise<TunnelRuntimeDto[]> {
    return callBackend("ops_tunnel_list", { hostId }, () => []);
  },

  async opsTunnelSaveRule(hostId: string, rule: TunnelRuleDto): Promise<TunnelRuntimeDto[]> {
    return callBackend("ops_tunnel_save_rule", { hostId, rule }, () => []);
  },

  async opsTunnelDeleteRule(hostId: string, ruleId: string): Promise<TunnelRuntimeDto[]> {
    return callBackend("ops_tunnel_delete_rule", { hostId, ruleId }, () => []);
  },

  async opsTunnelStart(hostId: string, ruleId: string): Promise<TunnelRuntimeDto[]> {
    return callBackend("ops_tunnel_start", { hostId, ruleId }, () => {
      throw new Error(t("启动 SSH 端口转发需在 Tauri 桌面端运行（pnpm tauri dev）。", "Starting SSH port forwarding requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsTunnelStop(hostId: string, ruleId: string): Promise<TunnelRuntimeDto[]> {
    return callBackend("ops_tunnel_stop", { hostId, ruleId }, () => []);
  },

  async opsListRecipes(): Promise<DeployRecipeDto[]> {
    return callBackend("ops_list_recipes", {}, () => loadLocalOpsRecipes());
  },

  async opsSaveRecipe(recipe: DeployRecipeDto): Promise<DeployRecipeDto[]> {
    const normalized: DeployRecipeDto = {
      ...recipe,
      id: recipe.id.trim() || `recipe-${Date.now()}`,
    };
    return callBackend("ops_save_recipe", { recipe: normalized }, () => {
      const current = loadLocalOpsRecipes();
      const exists = current.some((r) => r.id === normalized.id);
      const next = exists
        ? current.map((r) => (r.id === normalized.id ? normalized : r))
        : [...current, normalized];
      saveLocalOpsRecipes(next);
      return next;
    });
  },

  async opsDeleteRecipe(recipeId: string): Promise<DeployRecipeDto[]> {
    return callBackend("ops_delete_recipe", { recipeId }, () => {
      const next = loadLocalOpsRecipes().filter((r) => r.id !== recipeId);
      saveLocalOpsRecipes(next);
      return next;
    });
  },

  async opsRunRecipe(recipeId: string): Promise<DeployRecipeDto> {
    return callBackend("ops_run_recipe", { recipeId }, () => {
      throw new Error(t("执行远程部署配方依赖纯 Rust russh 引擎，请运行 pnpm tauri dev 启动 Tauri 桌面端。", "Running deploy recipes requires the Tauri desktop russh engine (pnpm tauri dev)."));
    });
  },

  async opsListQuickCommands(): Promise<QuickCommandDto[]> {
    return callBackend("ops_list_quick_commands", {}, () => loadLocalOpsQuickCmds());
  },

  async opsSaveQuickCommand(item: QuickCommandDto): Promise<QuickCommandDto[]> {
    const normalized: QuickCommandDto = {
      ...item,
      id: item.id.trim() || `qc-${Date.now()}`,
    };
    return callBackend("ops_save_quick_command", { item: normalized }, () => {
      const current = loadLocalOpsQuickCmds();
      const exists = current.some((q) => q.id === normalized.id);
      const next = exists
        ? current.map((q) => (q.id === normalized.id ? normalized : q))
        : [...current, normalized];
      saveLocalOpsQuickCmds(next);
      return next;
    });
  },

  async opsDeleteQuickCommand(id: string): Promise<QuickCommandDto[]> {
    return callBackend("ops_delete_quick_command", { id }, () => {
      const next = loadLocalOpsQuickCmds().filter((q) => q.id !== id);
      saveLocalOpsQuickCmds(next);
      return next;
    });
  },

  async opsQueryAuditLog(opts?: {
    hostId?: string;
    action?: string;
    limit?: number;
  }): Promise<AuditQueryResultDto> {
    return callBackend(
      "ops_query_audit_log",
      {
        hostId: opts?.hostId ?? null,
        action: opts?.action ?? null,
        limit: opts?.limit ?? 150,
      },
      () => ({
        entries: [],
        chainValid: true,
        totalRecords: 0,
        brokenAtSeq: null,
      })
    );
  },

  async opsMcpGetStatus(): Promise<OpsMcpStatusDto> {
    return callBackend("ops_mcp_get_status", {}, () => {
      const hosts = loadLocalOpsHosts();
      return {
        running: false,
        endpointUrl: "http://127.0.0.1:28765/mcp",
        activeSessions: 0,
        totalRequests: 0,
        totalToolCalls: 0,
        hostsCount: hosts.length,
        exposedHostsCount: hosts.filter((h) => h.mcpAccess !== false).length,
        dataDir: "",
        stdioBinaryPath: "riffwave-ops-mcp",
        stdioBinaryFound: false,
        settings: {
          enabled: true,
          autoStartHttp: false,
          httpBind: "127.0.0.1:28765",
          authMode: "bearer_token",
          hasBearerToken: false,
          bearerTokenPreview: "",
          allowedOrigins: [],
          oauth: {
            issuer: "",
            resource: "",
            jwksFile: "",
            requiredScope: "riffwave:ops:mcp",
            allowedSubjects: [],
          },
          readOnlyMode: false,
          useSavedCredentials: true,
          allowCommands: true,
          allowSudo: false,
          allowFileTransfers: false,
          allowFileWrites: false,
          allowDestructiveOps: false,
          allowDeployRecipes: false,
          allowConfigImport: false,
          auditEnabled: true,
          commandGuardrailEnabled: true,
          extraBlockedPatterns: [],
        },
        tools: [],
        recentCalls: [],
      };
    });
  },

  async opsMcpUpdateSettings(settings: OpsMcpSettingsDto): Promise<OpsMcpStatusDto> {
    return callBackend("ops_mcp_update_settings", { settings }, () => {
      throw new Error(t("MCP 服务设置需在 Tauri 桌面端保存（pnpm tauri dev）。", "Saving MCP server settings requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsMcpStartServer(): Promise<OpsMcpStatusDto> {
    return callBackend("ops_mcp_start_server", {}, () => {
      throw new Error(t("嵌入式 MCP HTTP 服务需在 Tauri 桌面端启动（pnpm tauri dev）。", "Starting the embedded MCP HTTP server requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsMcpStopServer(): Promise<OpsMcpStatusDto> {
    return callBackend("ops_mcp_stop_server", {}, () => {
      throw new Error(t("嵌入式 MCP HTTP 服务需在 Tauri 桌面端停止（pnpm tauri dev）。", "Stopping the embedded MCP HTTP server requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsMcpRotateToken(): Promise<OpsMcpStatusDto> {
    return callBackend("ops_mcp_rotate_token", {}, () => {
      throw new Error(t("令牌轮换需在 Tauri 桌面端运行（pnpm tauri dev）。", "Token rotation requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsMcpRevealToken(): Promise<string> {
    return callBackend("ops_mcp_reveal_token", {}, () => {
      throw new Error(t("令牌读取需在 Tauri 桌面端运行（pnpm tauri dev）。", "Reading the token requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async opsMcpSetHostAccess(hostId: string, allowed: boolean): Promise<HostProfileDto[]> {
    return callBackend("ops_mcp_set_host_access", { hostId, allowed }, () => {
      const next = loadLocalOpsHosts().map((h) =>
        h.id === hostId ? { ...h, mcpAccess: allowed } : h
      );
      saveLocalOpsHosts(next);
      return next;
    });
  },

  async opsMcpTestTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    return callBackend("ops_mcp_test_tool", { toolName, arguments: args }, () => {
      throw new Error(t("MCP 工具调试台需在 Tauri 桌面端运行（pnpm tauri dev）。", "MCP tool playground requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  /* ==================== core-db (DB Studio) ==================== */
  async dbListConnections(): Promise<DbConnectionProfileDto[]> {
    return callBackend("db_list_connections", {}, () => loadLocalDbConnections());
  },

  async dbSaveConnection(connection: DbConnectionProfileDto): Promise<DbConnectionProfileDto[]> {
    const normalized: DbConnectionProfileDto = {
      ...connection,
      id: connection.id.trim() || `db-${Date.now()}`,
      hasPassword: Boolean(connection.password || connection.hasPassword),
      hasUri: Boolean(connection.uri || connection.hasUri),
    };
    return callBackend("db_save_connection", { connection: normalized }, () => {
      const current = loadLocalDbConnections();
      const exists = current.some((c) => c.id === normalized.id);
      const next = exists
        ? current.map((c) => (c.id === normalized.id ? normalized : c))
        : [...current, normalized];
      saveLocalDbConnections(next);
      return next;
    });
  },

  async dbDeleteConnection(connectionId: string): Promise<DbConnectionProfileDto[]> {
    return callBackend("db_delete_connection", { connectionId }, () => {
      const next = loadLocalDbConnections().filter((c) => c.id !== connectionId);
      saveLocalDbConnections(next);
      return next;
    });
  },

  async dbDisconnect(connectionId: string): Promise<void> {
    return callBackend("db_disconnect", { connectionId }, () => undefined);
  },

  async dbTestConnection(connectionId: string): Promise<DbConnectionTestResultDto> {
    return callBackend("db_test_connection", { connectionId }, () => ({
      ok: false,
      latencyMs: 0,
      error: t("浏览器预览模式无法建立数据库 Socket 连接，请运行 pnpm tauri dev 启动桌面端。", "Browser preview mode cannot open database sockets. Run `pnpm tauri dev` to start the desktop app."),
    }));
  },

  async dbTestConnectionDraft(
    connection: DbConnectionProfileDto
  ): Promise<DbConnectionTestResultDto> {
    return callBackend("db_test_connection_draft", { connection }, () => ({
      ok: false,
      latencyMs: 0,
      error: t("浏览器预览模式无法建立数据库 Socket 连接，请运行 pnpm tauri dev 启动桌面端。", "Browser preview mode cannot open database sockets. Run `pnpm tauri dev` to start the desktop app."),
    }));
  },

  async dbParseUri(uri: string): Promise<ParsedDbUriDto> {
    return callBackend("db_parse_uri", { uri }, () => parseBrowserDbUri(uri));
  },

  async dbGetSchemaTree(connectionId: string, database?: string): Promise<DbSchemaTreeDto> {
    return callBackend(
      "db_get_schema_tree",
      { connectionId, database: database || null },
      () => {
        throw new Error(t("读取数据库 Schema 需在 Tauri 桌面端运行（pnpm tauri dev）。", "Reading database schema requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbDescribeTable(
    connectionId: string,
    table: string,
    opts?: { database?: string | null; schema?: string | null }
  ): Promise<DbTableStructureDto> {
    return callBackend(
      "db_describe_table",
      {
        connectionId,
        database: opts?.database ?? null,
        schema: opts?.schema ?? null,
        table,
      },
      () => {
        throw new Error(t("读取表结构需在 Tauri 桌面端运行（pnpm tauri dev）。", "Describing table structure requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbFetchTableData(
    connectionId: string,
    request: DbTableDataRequestDto
  ): Promise<DbQueryResultDto> {
    return callBackend("db_fetch_table_data", { connectionId, request }, () => {
      throw new Error(t("浏览表数据需在 Tauri 桌面端运行（pnpm tauri dev）。", "Browsing table data requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMutateRow(
    connectionId: string,
    table: string,
    mutation: DbRowMutationDto,
    opts?: { database?: string | null; schema?: string | null }
  ): Promise<number> {
    return callBackend(
      "db_mutate_row",
      {
        connectionId,
        database: opts?.database ?? null,
        schema: opts?.schema ?? null,
        table,
        mutation,
      },
      () => {
        throw new Error(t("修改表数据需在 Tauri 桌面端运行（pnpm tauri dev）。", "Mutating table rows requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbExecuteQuery(
    connectionId: string,
    query: string,
    opts?: { database?: string | null; maxRows?: number }
  ): Promise<DbQueryResultDto> {
    return callBackend(
      "db_execute_query",
      {
        connectionId,
        database: opts?.database ?? null,
        query,
        maxRows: opts?.maxRows ?? 500,
      },
      () => {
        throw new Error(t("执行数据库查询需在 Tauri 桌面端运行（pnpm tauri dev）。", "Executing database queries requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbExplainQuery(
    connectionId: string,
    query: string,
    database?: string | null
  ): Promise<DbExplainResultDto> {
    return callBackend(
      "db_explain_query",
      { connectionId, database: database ?? null, query },
      () => {
        throw new Error(t("EXPLAIN 分析需在 Tauri 桌面端运行（pnpm tauri dev）。", "EXPLAIN analysis requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbExportResult(
    result: DbQueryResultDto,
    format: DbExportFormat,
    engine: DbEngine,
    tableName?: string | null
  ): Promise<string> {
    return callBackend(
      "db_export_result",
      { result, format, engine, tableName: tableName ?? null },
      () => {
        if (format === "json") {
          return JSON.stringify(
            result.rows.map((row) =>
              Object.fromEntries(result.columns.map((c, i) => [c.name, row[i] ?? null]))
            ),
            null,
            2
          );
        }
        const esc = (v: unknown) => {
          const s = v === null || v === undefined ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
          return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        if (format === "csv") {
          return [
            result.columns.map((c) => esc(c.name)).join(","),
            ...result.rows.map((r) => r.map(esc).join(",")),
          ].join("\n");
        }
        return JSON.stringify(result.rows, null, 2);
      }
    );
  },

  async dbRedisScanKeys(
    connectionId: string,
    dbIndex: number,
    pattern: string,
    cursor = "0",
    count = 100
  ): Promise<RedisScanResultDto> {
    return callBackend(
      "db_redis_scan_keys",
      { connectionId, dbIndex, pattern, cursor, count },
      () => {
        throw new Error(t("Redis 浏览需在 Tauri 桌面端运行（pnpm tauri dev）。", "Browsing Redis keys requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbRedisGetKey(
    connectionId: string,
    dbIndex: number,
    key: string
  ): Promise<RedisKeyDetailDto> {
    return callBackend(
      "db_redis_get_key",
      { connectionId, dbIndex, key },
      () => {
        throw new Error(t("Redis 键值读取需在 Tauri 桌面端运行（pnpm tauri dev）。", "Reading Redis keys requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbRedisSetKey(connectionId: string, input: RedisSetKeyInputDto): Promise<void> {
    return callBackend("db_redis_set_key", { connectionId, input }, () => {
      throw new Error(t("Redis 写入需在 Tauri 桌面端运行（pnpm tauri dev）。", "Writing Redis keys requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbRedisDeleteKey(connectionId: string, dbIndex: number, key: string): Promise<number> {
    return callBackend("db_redis_delete_key", { connectionId, dbIndex, key }, () => {
      throw new Error(t("Redis 删除需在 Tauri 桌面端运行（pnpm tauri dev）。", "Deleting Redis keys requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbRedisExec(connectionId: string, dbIndex: number, command: string): Promise<unknown> {
    return callBackend("db_redis_exec", { connectionId, dbIndex, command }, () => {
      throw new Error(t("Redis 命令执行需在 Tauri 桌面端运行（pnpm tauri dev）。", "Executing Redis commands requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMongoQuery(
    connectionId: string,
    request: MongoQueryRequestDto
  ): Promise<DbQueryResultDto> {
    return callBackend("db_mongo_query", { connectionId, request }, () => {
      throw new Error(t("MongoDB 查询需在 Tauri 桌面端运行（pnpm tauri dev）。", "MongoDB queries require the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMongoMutate(
    connectionId: string,
    request: MongoMutateRequestDto
  ): Promise<unknown> {
    return callBackend("db_mongo_mutate", { connectionId, request }, () => {
      throw new Error(t("MongoDB 文档写入需在 Tauri 桌面端运行（pnpm tauri dev）。", "MongoDB document writes require the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbListSavedQueries(): Promise<SavedQueryDto[]> {
    return callBackend("db_list_saved_queries", {}, () => loadLocalDbSavedQueries());
  },

  async dbSaveQuery(query: SavedQueryDto): Promise<SavedQueryDto[]> {
    const normalized: SavedQueryDto = {
      ...query,
      id: query.id.trim() || `sq-${Date.now()}`,
      updatedAt: new Date().toISOString().slice(0, 16).replace("T", " "),
    };
    return callBackend("db_save_query", { query: normalized }, () => {
      const current = loadLocalDbSavedQueries();
      const exists = current.some((q) => q.id === normalized.id);
      const next = exists
        ? current.map((q) => (q.id === normalized.id ? normalized : q))
        : [normalized, ...current];
      saveLocalDbSavedQueries(next);
      return next;
    });
  },

  async dbDeleteQuery(queryId: string): Promise<SavedQueryDto[]> {
    return callBackend("db_delete_query", { queryId }, () => {
      const next = loadLocalDbSavedQueries().filter((q) => q.id !== queryId);
      saveLocalDbSavedQueries(next);
      return next;
    });
  },

  async dbListHistory(connectionId?: string): Promise<QueryHistoryEntryDto[]> {
    return callBackend(
      "db_list_history",
      { connectionId: connectionId ?? null },
      () => loadLocalDbHistory().filter((h) => !connectionId || h.connectionId === connectionId)
    );
  },

  async dbClearHistory(connectionId?: string): Promise<void> {
    return callBackend("db_clear_history", { connectionId: connectionId ?? null }, () => {
      const next = connectionId
        ? loadLocalDbHistory().filter((h) => h.connectionId !== connectionId)
        : [];
      writeJson(STORAGE_DB_HISTORY, next);
    });
  },

  async dbFetchMetrics(connectionId: string, database?: string | null): Promise<DbServerMetricsDto> {
    return callBackend(
      "db_fetch_metrics",
      { connectionId, database: database ?? null },
      () => {
        throw new Error(t("采集数据库监控指标需在 Tauri 桌面端运行（pnpm tauri dev）。", "Collecting database metrics requires the Tauri desktop app (pnpm tauri dev)."));
      }
    );
  },

  async dbErrorToDiagnostic(payload: {
    connectionName: string;
    engine: string;
    database?: string | null;
    query: string;
    errorMessage: string;
    schemaHint?: string | null;
  }): Promise<DiagnosticContext> {
    return callBackend(
      "db_error_to_diagnostic",
      {
        connectionName: payload.connectionName,
        engine: payload.engine,
        database: payload.database ?? null,
        query: payload.query,
        errorMessage: payload.errorMessage,
        schemaHint: payload.schemaHint ?? null,
      },
      () => ({
        id: `diag-db-${Date.now()}`,
        source: "db_query_error",
        severity: "error",
        title: t(
          `数据库查询异常：${payload.connectionName} (${payload.engine}${payload.database ? `/${payload.database}` : ""})`,
          `Database query error: ${payload.connectionName} (${payload.engine}${payload.database ? `/${payload.database}` : ""})`
        ),
        summary: t(`连接 ${payload.connectionName} 执行查询失败。`, `Query failed on connection ${payload.connectionName}.`),
        createdAt: new Date().toLocaleTimeString(),
        metadata: {
          connection: payload.connectionName,
          engine: payload.engine,
          ...(payload.database ? { database: payload.database } : {}),
          query: payload.query,
          ...(payload.schemaHint ? { schemaHint: payload.schemaHint } : {}),
        },
        rawExcerpt: payload.errorMessage,
        suggestedPromptZh: t(
          `请诊断并修复连接 \`${payload.connectionName}\`（引擎 \`${payload.engine}\`）上执行失败的查询：\n\n\`\`\`sql\n${payload.query}\n\`\`\`\n\n错误信息：\n\`\`\`\n${payload.errorMessage}\n\`\`\``,
          `Please diagnose and fix the failed query on connection \`${payload.connectionName}\` (engine \`${payload.engine}\`):\n\n\`\`\`sql\n${payload.query}\n\`\`\`\n\nError:\n\`\`\`\n${payload.errorMessage}\n\`\`\``
        ),
      })
    );
  },

  async dbQueryAuditLog(opts?: {
    connectionId?: string;
    action?: string;
    limit?: number;
  }): Promise<DbAuditQueryResultDto> {
    return callBackend(
      "db_query_audit_log",
      {
        connectionId: opts?.connectionId ?? null,
        action: opts?.action ?? null,
        limit: opts?.limit ?? 150,
      },
      () => ({
        entries: [],
        chainValid: true,
        totalRecords: 0,
        brokenAtSeq: null,
      })
    );
  },

  async dbMcpGetStatus(): Promise<DbMcpStatusDto> {
    return callBackend("db_mcp_get_status", {}, () => {
      const conns = loadLocalDbConnections();
      return {
        running: false,
        endpointUrl: "http://127.0.0.1:28766/mcp",
        activeSessions: 0,
        totalRequests: 0,
        totalToolCalls: 0,
        connectionsCount: conns.length,
        exposedConnectionsCount: conns.filter((c) => c.mcpAccess !== false).length,
        dataDir: "",
        stdioBinaryPath: "riffwave-db-mcp",
        stdioBinaryFound: false,
        settings: {
          enabled: true,
          autoStartHttp: false,
          httpBind: "127.0.0.1:28766",
          authMode: "bearer_token",
          hasBearerToken: false,
          bearerTokenPreview: "",
          allowedOrigins: [],
          oauth: {
            issuer: "",
            resource: "",
            jwksFile: "",
            requiredScope: "riffwave:db:mcp",
            allowedSubjects: [],
          },
          readOnlyMode: true,
          allowWriteQueries: false,
          allowDdl: false,
          allowExplain: true,
          maxRows: 500,
          auditEnabled: true,
          guardrailEnabled: true,
          extraBlockedPatterns: [],
        },
        tools: [],
        recentCalls: [],
      };
    });
  },

  async dbMcpUpdateSettings(settings: DbMcpSettingsDto): Promise<DbMcpStatusDto> {
    return callBackend("db_mcp_update_settings", { settings }, () => {
      throw new Error(t("DB MCP 设置需在 Tauri 桌面端保存（pnpm tauri dev）。", "Saving DB MCP settings requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMcpStartServer(): Promise<DbMcpStatusDto> {
    return callBackend("db_mcp_start_server", {}, () => {
      throw new Error(t("嵌入式 DB MCP HTTP 服务需在 Tauri 桌面端启动（pnpm tauri dev）。", "Starting the embedded DB MCP HTTP server requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMcpStopServer(): Promise<DbMcpStatusDto> {
    return callBackend("db_mcp_stop_server", {}, () => {
      throw new Error(t("嵌入式 DB MCP HTTP 服务需在 Tauri 桌面端停止（pnpm tauri dev）。", "Stopping the embedded DB MCP HTTP server requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMcpRotateToken(): Promise<DbMcpStatusDto> {
    return callBackend("db_mcp_rotate_token", {}, () => {
      throw new Error(t("令牌轮换需在 Tauri 桌面端运行（pnpm tauri dev）。", "Token rotation requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMcpRevealToken(): Promise<string> {
    return callBackend("db_mcp_reveal_token", {}, () => {
      throw new Error(t("令牌读取需在 Tauri 桌面端运行（pnpm tauri dev）。", "Reading the token requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },

  async dbMcpSetConnectionAccess(
    connectionId: string,
    allowed: boolean
  ): Promise<DbConnectionProfileDto[]> {
    return callBackend("db_mcp_set_connection_access", { connectionId, allowed }, () => {
      const next = loadLocalDbConnections().map((c) =>
        c.id === connectionId ? { ...c, mcpAccess: allowed } : c
      );
      saveLocalDbConnections(next);
      return next;
    });
  },

  async dbMcpTestTool(
    toolName: string,
    args: Record<string, unknown>
  ): Promise<unknown> {
    return callBackend("db_mcp_test_tool", { toolName, arguments: args }, () => {
      throw new Error(t("DB MCP 工具调试台需在 Tauri 桌面端运行（pnpm tauri dev）。", "DB MCP tool playground requires the Tauri desktop app (pnpm tauri dev)."));
    });
  },
};

/* ==================== Real Pure-TypeScript Line + Word Diff Engine ==================== */

interface RawLineOp {
  kind: "context" | "removed" | "added";
  oldLine?: number;
  newLine?: number;
  text: string;
}

const WORD_TOKEN_REGEX = /(\s+|[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff])/gu;

function tokenizeForWordDiff(line: string): string[] {
  if (!line) return [];
  return line.match(WORD_TOKEN_REGEX) ?? [line];
}

function mergeDiffSpans(spans: DiffSpan[]): DiffSpan[] {
  if (spans.length === 0) return [{ text: "", emphasized: false }];
  const merged: DiffSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const prev = merged[merged.length - 1];
    if (prev && prev.emphasized === span.emphasized) {
      prev.text += span.text;
    } else {
      merged.push({ text: span.text, emphasized: span.emphasized });
    }
  }
  return merged.length > 0 ? merged : [{ text: "", emphasized: false }];
}

function computeTokenSpans(oldLine: string, newLine: string): { oldSpans: DiffSpan[]; newSpans: DiffSpan[] } {
  if (oldLine === newLine) {
    return {
      oldSpans: [{ text: oldLine, emphasized: false }],
      newSpans: [{ text: newLine, emphasized: false }],
    };
  }
  const oldTokens = tokenizeForWordDiff(oldLine);
  const newTokens = tokenizeForWordDiff(newLine);
  if (oldTokens.length === 0 || newTokens.length === 0) {
    return {
      oldSpans: [{ text: oldLine, emphasized: oldTokens.length > 0 }],
      newSpans: [{ text: newLine, emphasized: newTokens.length > 0 }],
    };
  }

  // Trim matching token prefix & suffix first
  let prefix = 0;
  while (prefix < oldTokens.length && prefix < newTokens.length && oldTokens[prefix] === newTokens[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldTokens.length - prefix &&
    suffix < newTokens.length - prefix &&
    oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]
  ) {
    suffix++;
  }

  const oldMid = oldTokens.slice(prefix, oldTokens.length - suffix);
  const newMid = newTokens.slice(prefix, newTokens.length - suffix);
  const om = oldMid.length;
  const nm = newMid.length;

  const oldRaw: DiffSpan[] = [];
  const newRaw: DiffSpan[] = [];

  if (prefix > 0) {
    const prefixText = oldTokens.slice(0, prefix).join("");
    oldRaw.push({ text: prefixText, emphasized: false });
    newRaw.push({ text: prefixText, emphasized: false });
  }

  if (om > 0 && nm > 0 && om * nm <= 250_000) {
    const cols = nm + 1;
    const dp = new Int32Array((om + 1) * cols);
    for (let i = om - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      const a = oldMid[i];
      for (let j = nm - 1; j >= 0; j--) {
        if (a === newMid[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < om && j < nm) {
      if (oldMid[i] === newMid[j]) {
        oldRaw.push({ text: oldMid[i], emphasized: false });
        newRaw.push({ text: newMid[j], emphasized: false });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        oldRaw.push({ text: oldMid[i], emphasized: true });
        i++;
      } else {
        newRaw.push({ text: newMid[j], emphasized: true });
        j++;
      }
    }
    while (i < om) {
      oldRaw.push({ text: oldMid[i], emphasized: true });
      i++;
    }
    while (j < nm) {
      newRaw.push({ text: newMid[j], emphasized: true });
      j++;
    }
  } else {
    if (om > 0) oldRaw.push({ text: oldMid.join(""), emphasized: true });
    if (nm > 0) newRaw.push({ text: newMid.join(""), emphasized: true });
  }

  if (suffix > 0) {
    const suffixText = oldTokens.slice(oldTokens.length - suffix).join("");
    oldRaw.push({ text: suffixText, emphasized: false });
    newRaw.push({ text: suffixText, emphasized: false });
  }

  return {
    oldSpans: mergeDiffSpans(oldRaw),
    newSpans: mergeDiffSpans(newRaw),
  };
}

function buildHunkLinesWithWordEmphasis(slice: RawLineOp[]): WordDiffLine[] {
  const result: WordDiffLine[] = [];
  let idx = 0;
  while (idx < slice.length) {
    const op = slice[idx];
    if (op.kind === "context") {
      result.push({
        kind: "context",
        oldLine: op.oldLine,
        newLine: op.newLine,
        spans: [{ text: op.text, emphasized: false }],
      });
      idx++;
      continue;
    }

    const removedBlock: RawLineOp[] = [];
    while (idx < slice.length && slice[idx].kind === "removed") {
      removedBlock.push(slice[idx]);
      idx++;
    }
    const addedBlock: RawLineOp[] = [];
    while (idx < slice.length && slice[idx].kind === "added") {
      addedBlock.push(slice[idx]);
      idx++;
    }

    const pairedCount = Math.min(removedBlock.length, addedBlock.length);
    const removedSpans: DiffSpan[][] = new Array(removedBlock.length);
    const addedSpans: DiffSpan[][] = new Array(addedBlock.length);

    for (let k = 0; k < pairedCount; k++) {
      const { oldSpans, newSpans } = computeTokenSpans(removedBlock[k].text, addedBlock[k].text);
      removedSpans[k] = oldSpans;
      addedSpans[k] = newSpans;
    }
    for (let k = pairedCount; k < removedBlock.length; k++) {
      removedSpans[k] = [{ text: removedBlock[k].text, emphasized: false }];
    }
    for (let k = pairedCount; k < addedBlock.length; k++) {
      addedSpans[k] = [{ text: addedBlock[k].text, emphasized: false }];
    }

    for (let k = 0; k < removedBlock.length; k++) {
      result.push({
        kind: "removed",
        oldLine: removedBlock[k].oldLine,
        spans: removedSpans[k],
      });
    }
    for (let k = 0; k < addedBlock.length; k++) {
      result.push({
        kind: "added",
        newLine: addedBlock[k].newLine,
        spans: addedSpans[k],
      });
    }
  }
  return result;
}

function computeLocalWordDiff(
  oldText: string,
  newText: string,
  options?: { ignoreWhitespace?: boolean; contextLines?: number }
): WordDiffResult {
  const ignoreWhitespace = options?.ignoreWhitespace ?? false;
  const CONTEXT_LINES = Math.max(0, options?.contextLines ?? 3);

  const normalizeKey = (line: string) =>
    ignoreWhitespace ? line.replace(/\s+/g, " ").trim() : line;

  const normOld = oldText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const normNew = newText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (normOld === normNew) {
    return { additions: 0, deletions: 0, hunks: [] };
  }

  const oldLines = normOld.length === 0 ? [] : normOld.split("\n");
  const newLines = normNew.length === 0 ? [] : normNew.split("\n");
  const oldKeys = oldLines.map(normalizeKey);
  const newKeys = newLines.map(normalizeKey);
  const m = oldLines.length;
  const n = newLines.length;

  // Trim identical prefix and suffix lines
  let prefix = 0;
  while (prefix < m && prefix < n && oldKeys[prefix] === newKeys[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < m - prefix &&
    suffix < n - prefix &&
    oldKeys[m - 1 - suffix] === newKeys[n - 1 - suffix]
  ) {
    suffix++;
  }

  const ops: RawLineOp[] = [];
  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "context", oldLine: i + 1, newLine: i + 1, text: newLines[i] });
  }

  const oldMid = oldLines.slice(prefix, m - suffix);
  const newMid = newLines.slice(prefix, n - suffix);
  const oldMidKeys = oldKeys.slice(prefix, m - suffix);
  const newMidKeys = newKeys.slice(prefix, n - suffix);
  const om = oldMid.length;
  const nm = newMid.length;

  let additions = 0;
  let deletions = 0;

  if (om > 0 && nm > 0 && om * nm <= 4_000_000) {
    const cols = nm + 1;
    const dp = new Int32Array((om + 1) * cols);
    for (let i = om - 1; i >= 0; i--) {
      const rowOffset = i * cols;
      const nextRowOffset = (i + 1) * cols;
      const a = oldMidKeys[i];
      for (let j = nm - 1; j >= 0; j--) {
        if (a === newMidKeys[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < om && j < nm) {
      if (oldMidKeys[i] === newMidKeys[j]) {
        ops.push({
          kind: "context",
          oldLine: prefix + i + 1,
          newLine: prefix + j + 1,
          text: newMid[j],
        });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ kind: "removed", oldLine: prefix + i + 1, text: oldMid[i] });
        deletions++;
        i++;
      } else {
        ops.push({ kind: "added", newLine: prefix + j + 1, text: newMid[j] });
        additions++;
        j++;
      }
    }
    while (i < om) {
      ops.push({ kind: "removed", oldLine: prefix + i + 1, text: oldMid[i] });
      deletions++;
      i++;
    }
    while (j < nm) {
      ops.push({ kind: "added", newLine: prefix + j + 1, text: newMid[j] });
      additions++;
      j++;
    }
  } else {
    for (let i = 0; i < om; i++) {
      ops.push({ kind: "removed", oldLine: prefix + i + 1, text: oldMid[i] });
      deletions++;
    }
    for (let j = 0; j < nm; j++) {
      ops.push({ kind: "added", newLine: prefix + j + 1, text: newMid[j] });
      additions++;
    }
  }

  for (let s = 0; s < suffix; s++) {
    const oldIdx = m - suffix + s;
    const newIdx = n - suffix + s;
    ops.push({ kind: "context", oldLine: oldIdx + 1, newLine: newIdx + 1, text: newLines[newIdx] });
  }

  // Partition into unified hunks with configurable surrounding context
  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== "context") changedIndices.push(idx);
  }
  if (changedIndices.length === 0) {
    return { additions: 0, deletions: 0, hunks: [] };
  }

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      ranges.push([start, end]);
    }
  }

  const hunks: WordDiffHunk[] = ranges.map(([start, end]) => {
    const slice = ops.slice(start, end + 1);
    let oldCount = 0;
    let newCount = 0;
    let firstOld: number | undefined;
    let firstNew: number | undefined;

    for (const op of slice) {
      if (op.kind === "context" || op.kind === "removed") {
        oldCount++;
        if (firstOld === undefined && op.oldLine !== undefined) firstOld = op.oldLine;
      }
      if (op.kind === "context" || op.kind === "added") {
        newCount++;
        if (firstNew === undefined && op.newLine !== undefined) firstNew = op.newLine;
      }
    }

    const oldStart = oldCount > 0 ? (firstOld ?? 1) : 0;
    const newStart = newCount > 0 ? (firstNew ?? 1) : 0;

    return {
      header: `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`,
      oldStart,
      newStart,
      lines: buildHunkLinesWithWordEmphasis(slice),
    };
  });

  return { additions, deletions, hunks };
}

/* ==================== Real Browser HTTP Execution Helper (API Lab) ==================== */

function interpolateHttpTemplate(input: string, variables: Record<string, string>): string {
  if (!input || !input.includes("{{")) return input;
  return input.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(variables, key) ? variables[key] : match
  );
}

async function executeBrowserHttpRequest(
  spec: HttpRequestSpec,
  env: EnvironmentProfile,
  workspacePath: string
): Promise<HttpResponseSnapshot> {
  const vars = env?.variables ?? {};
  const rawUrl = interpolateHttpTemplate((spec.url ?? "").trim(), vars);
  if (!rawUrl) {
    throw new Error(t("请求 URL 不能为空，请填写有效的 http:// 或 https:// 地址。", "Request URL cannot be empty. Enter a valid http:// or https:// URL."));
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(t(`请求 URL 格式无效：${rawUrl}（请检查协议前缀或环境变量模板是否正确配置）。`, `Invalid request URL: ${rawUrl} (check the protocol prefix or environment variables).`));
  }

  for (const param of spec.params ?? []) {
    if (!param.enabled) continue;
    const key = interpolateHttpTemplate(param.key.trim(), vars);
    if (!key) continue;
    const value = interpolateHttpTemplate(param.value ?? "", vars);
    parsedUrl.searchParams.append(key, value);
  }

  const finalUrl = parsedUrl.toString();
  const headers = new Headers();
  for (const header of spec.headers ?? []) {
    if (!header.enabled) continue;
    const key = interpolateHttpTemplate(header.key.trim(), vars);
    if (!key) continue;
    const value = interpolateHttpTemplate(header.value ?? "", vars);
    try {
      headers.append(key, value);
    } catch {
      throw new Error(t(`请求头「${key}」名称或值包含非法字符，请检查后重试。`, `Header "${key}" contains invalid characters.`));
    }
  }

  let body: string | undefined;
  const allowsBody = spec.method !== "GET" && spec.method !== "HEAD";
  if (allowsBody && spec.bodyType !== "none") {
    const resolvedBody = interpolateHttpTemplate(spec.body ?? "", vars);
    body = resolvedBody;
    if (!headers.has("content-type")) {
      if (spec.bodyType === "json") {
        headers.set("Content-Type", "application/json");
      } else if (spec.bodyType === "form") {
        headers.set("Content-Type", "application/x-www-form-urlencoded");
      } else if (spec.bodyType === "raw") {
        headers.set("Content-Type", "text/plain;charset=UTF-8");
      }
    }
  }

  const timeoutMs = Math.max(500, spec.timeoutMs || 15_000);
  const controller = new AbortController();
  let timedOut = false;
  const timer = globalThis.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const started = performance.now();
  try {
    const resp = await fetch(finalUrl, {
      method: spec.method,
      headers,
      body,
      signal: controller.signal,
      redirect: spec.followRedirects ? "follow" : "manual",
    });

    const buffer = await resp.arrayBuffer();
    const durationMs = Math.max(1, Math.round(performance.now() - started));
    const sizeBytes = buffer.byteLength;
    const bodyRaw = new TextDecoder("utf-8", { fatal: false }).decode(buffer);
    const contentType = resp.headers.get("content-type") || "application/octet-stream";

    const respHeaders: Array<{ key: string; value: string }> = [];
    resp.headers.forEach((value, key) => {
      respHeaders.push({ key, value });
    });

    let bodyPretty = bodyRaw;
    const trimmedBody = bodyRaw.trim();
    if (
      trimmedBody.length > 0 &&
      (contentType.toLowerCase().includes("json") ||
        trimmedBody.startsWith("{") ||
        trimmedBody.startsWith("["))
    ) {
      try {
        bodyPretty = JSON.stringify(JSON.parse(trimmedBody), null, 2);
      } catch {
        bodyPretty = bodyRaw;
      }
    }

    const timestamp = new Date().toLocaleTimeString(t("zh-CN", "en-US"), { hour12: false });
    const historyItem: HttpHistoryItem = {
      id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp,
      method: spec.method,
      url: finalUrl,
      status: resp.status,
      durationMs,
    };
    const prevHistory = loadLocalHttpHistory(workspacePath);
    writeJson(httpHistoryKey(workspacePath), [historyItem, ...prevHistory].slice(0, 100));

    const diagnostic: DiagnosticContext | undefined =
      resp.status >= 400
        ? {
            id: `diag-http-${Date.now()}`,
            source: "http_failure",
            severity: resp.status >= 500 ? "error" : "warning",
            title: `HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ""} · ${spec.method} ${parsedUrl.pathname}`,
            summary: t(`请求 ${finalUrl} 返回状态码 ${resp.status}，耗时 ${durationMs} ms。`, `Request to ${finalUrl} returned status ${resp.status} in ${durationMs} ms.`),
            createdAt: timestamp,
            metadata: {
              method: spec.method,
              url: finalUrl,
              status: String(resp.status),
              durationMs: `${durationMs}ms`,
              contentType,
            },
            rawExcerpt: bodyPretty.slice(0, 2000),
            suggestedPromptZh: t(
              `API 请求 ${spec.method} ${finalUrl} 返回了 HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ""}（耗时 ${durationMs} ms）。请分析响应内容并排查后端代码中的错误原因：\n\n${bodyPretty.slice(0, 1500)}`,
              `API request ${spec.method} ${finalUrl} returned HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ""} (${durationMs} ms). Please analyze the response and investigate the backend error:\n\n${bodyPretty.slice(0, 1500)}`
            ),
          }
        : undefined;

    return {
      status: resp.status,
      statusText: resp.statusText || (resp.ok ? "OK" : "Error"),
      durationMs,
      sizeBytes,
      contentType,
      headers: respHeaders,
      bodyRaw,
      bodyPretty,
      diagnostic,
    };
  } catch (err) {
    if (timedOut) {
      throw new Error(t(`请求超时（超过 ${timeoutMs} ms）：${finalUrl}`, `Request timed out after ${timeoutMs} ms: ${finalUrl}`));
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof TypeError || /fetch|network|cors/i.test(msg)) {
      throw new Error(
        t(
          `浏览器预览模式直发请求 ${finalUrl} 被跨域策略（CORS）或网络拦截；请运行 pnpm tauri dev 启动桌面端，使用 Rust 原生 reqwest 引擎无 CORS 限制发包。`,
          `Direct request to ${finalUrl} in browser preview was blocked by CORS or network rules. Run \`pnpm tauri dev\` to send requests without CORS restrictions.`
        )
      );
    }
    throw err;
  } finally {
    globalThis.clearTimeout(timer);
  }
}

/* ==================== Real Browser Direct HTTP Completion Helper ==================== */

async function runBrowserDirectCompletion(
  prov: StoredProvider,
  model: string,
  turns: AiChatTurnInput[],
  opts: { systemPrompt?: string; temperature?: number; maxTokens?: number; signal?: AbortSignal }
): Promise<{ reply: string; model: string; inputTokens: number; outputTokens: number; tokensUsed: number }> {
  const base = prov.baseUrl.replace(/\/+$/, "");
  const headers: Record<string, string> = { "Content-Type": "application/json" };

  try {
    if (prov.protocol === "anthropic_messages") {
      if (prov.rawApiKey) headers["x-api-key"] = prov.rawApiKey;
      headers["anthropic-version"] = "2023-06-01";
      headers["anthropic-dangerous-direct-browser-access"] = "true";
      const url = base.endsWith("/messages") ? base : `${base}/v1/messages`;
      const resp = await fetch(url, {
        method: "POST",
        headers,
        signal: opts.signal,
        body: JSON.stringify({
          model,
          max_tokens: opts.maxTokens ?? 4096,
          temperature: opts.temperature ?? 0.2,
          system: opts.systemPrompt || undefined,
          messages: turns.filter((t) => t.role !== "system").map((t) => ({ role: t.role, content: t.content })),
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(json?.error?.message || `HTTP ${resp.status} ${resp.statusText}`);
      }
      const text = Array.isArray(json.content)
        ? json.content.map((c: { text?: string }) => c.text ?? "").join("")
        : "";
      const inputTokens = Number(json?.usage?.input_tokens ?? 0);
      const outputTokens = Number(json?.usage?.output_tokens ?? 0);
      return {
        reply: text || t("（模型返回了空内容）", "(Empty response from model)"),
        model: json.model || model,
        inputTokens,
        outputTokens,
        tokensUsed: inputTokens + outputTokens,
      };
    }

    if (prov.protocol === "gemini_generate") {
      const url = `${base}/models/${encodeURIComponent(model)}:generateContent`;
      if (prov.rawApiKey) {
        headers["x-goog-api-key"] = prov.rawApiKey;
      }
      const resp = await fetch(url, {
        method: "POST",
        headers,
        signal: opts.signal,
        body: JSON.stringify({
          systemInstruction: opts.systemPrompt ? { parts: [{ text: opts.systemPrompt }] } : undefined,
          contents: turns
            .filter((t) => t.role !== "system")
            .map((t) => ({
              role: t.role === "assistant" ? "model" : "user",
              parts: [{ text: t.content }],
            })),
          generationConfig: {
            temperature: opts.temperature ?? 0.2,
            maxOutputTokens: opts.maxTokens ?? 4096,
          },
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(json?.error?.message || `HTTP ${resp.status} ${resp.statusText}`);
      }
      const text =
        json?.candidates?.[0]?.content?.parts?.map((p: { text?: string }) => p.text ?? "").join("") ?? "";
      const inputTokens = Number(json?.usageMetadata?.promptTokenCount ?? 0);
      const outputTokens = Number(json?.usageMetadata?.candidatesTokenCount ?? 0);
      return {
        reply: text || t("（模型返回了空内容）", "(Empty response from model)"),
        model,
        inputTokens,
        outputTokens,
        tokensUsed: Number(json?.usageMetadata?.totalTokenCount ?? inputTokens + outputTokens),
      };
    }

    // OpenAI Chat / Responses compatible
    if (prov.rawApiKey) headers["Authorization"] = `Bearer ${prov.rawApiKey}`;
    const isResponses = prov.protocol === "openai_responses";
    const url = isResponses
      ? base.endsWith("/responses")
        ? base
        : `${base}/responses`
      : base.endsWith("/chat/completions")
        ? base
        : `${base}/chat/completions`;

    const payload = isResponses
      ? {
          model,
          instructions: opts.systemPrompt || undefined,
          input: turns.map((t) => ({ role: t.role, content: t.content })),
          temperature: opts.temperature ?? 0.2,
          max_output_tokens: opts.maxTokens ?? 4096,
        }
      : {
          model,
          temperature: opts.temperature ?? 0.2,
          max_tokens: opts.maxTokens ?? 4096,
          messages: [
            ...(opts.systemPrompt ? [{ role: "system", content: opts.systemPrompt }] : []),
            ...turns,
          ],
        };

    const resp = await fetch(url, {
      method: "POST",
      headers,
      signal: opts.signal,
      body: JSON.stringify(payload),
    });
    const json = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(json?.error?.message || `HTTP ${resp.status} ${resp.statusText}`);
    }

    const reply = isResponses
      ? json?.output_text ||
        json?.output?.[0]?.content?.map((c: { text?: string }) => c.text ?? "").join("") ||
        ""
      : json?.choices?.[0]?.message?.content || "";
    const inputTokens = Number(json?.usage?.prompt_tokens ?? json?.usage?.input_tokens ?? 0);
    const outputTokens = Number(json?.usage?.completion_tokens ?? json?.usage?.output_tokens ?? 0);
    return {
      reply: reply || t("（模型返回了空内容）", "(Empty response from model)"),
      model: json.model || model,
      inputTokens,
      outputTokens,
      tokensUsed: Number(json?.usage?.total_tokens ?? inputTokens + outputTokens),
    };
  } catch (err) {
    if (err instanceof TypeError && /fetch/i.test(err.message)) {
      throw new Error(
        t(
          `浏览器直连 ${base} 被跨域策略（CORS）或网络拦截；在 Tauri 桌面端中运行将由 Rust 原生引擎直发请求，天然无 CORS 限制。`,
          `Direct browser request to ${base} was blocked by CORS or network rules. Run the Tauri desktop app to bypass CORS via the Rust engine.`
        )
      );
    }
    throw err;
  }
}
