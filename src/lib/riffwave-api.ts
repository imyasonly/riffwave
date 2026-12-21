import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import {
  DEFAULT_WORKSPACE_PATH,
  MOCK_CHECKPOINTS,
  MOCK_COMMIT_GRAPH,
  MOCK_CONFLICT_FILE,
  MOCK_DEPLOY_RECIPES,
  MOCK_DETECTED_CLIS,
  MOCK_DISCOVERED_ROUTES,
  MOCK_ENVIRONMENTS,
  MOCK_FILE_TREE,
  MOCK_GATEWAY_STATUS,
  MOCK_GIT_DIFFS,
  MOCK_GIT_STATUS,
  MOCK_HOST_METRICS,
  MOCK_HOSTS,
  MOCK_HTTP_HISTORY,
  MOCK_HTTP_REQUESTS,
  MOCK_LOG_STREAM,
  MOCK_PROVIDERS,
  MOCK_REBASE_ITEMS,
  MOCK_REMOTE_SFTP,
  MOCK_SEARCH_MATCHES,
  MOCK_WORD_DIFF,
  getMockWindowedFile,
} from "@/lib/mock-data";
import type {
  ConflictFileDto,
  DeployRecipeDto,
  DetectedCliDto,
  DiagnosticContext,
  DiscoveredRoute,
  EnvironmentProfile,
  FileTreeNode,
  FullFileText,
  GatewayStatusDto,
  GitFileDiff,
  GitRepoStatus,
  GraphCommitNode,
  HostMetricsDto,
  HostProfileDto,
  HttpHistoryItem,
  HttpRequestSpec,
  HttpResponseSnapshot,
  LogStreamLine,
  ProviderConfigDto,
  RebaseTodoItem,
  SearchMatchItem,
  SftpEntry,
  ShadowCheckpointDto,
  SshExecResult,
  TransferSummary,
  UpsertProviderInput,
  WindowedFileContent,
  WordDiffResult,
} from "@/types/riffwave";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function callBackend<T>(command: string, args: Record<string, unknown>, fallback: () => Promise<T> | T): Promise<T> {
  if (isTauriRuntime()) {
    return invoke<T>(command, args);
  }
  return await fallback();
}

// Local interactive preview state for standalone Vite browser mode
let previewProviders = [...MOCK_PROVIDERS];
let previewGateway = { ...MOCK_GATEWAY_STATUS };
let previewGitStatus: GitRepoStatus = structuredClone(MOCK_GIT_STATUS);
let previewCheckpoints = [...MOCK_CHECKPOINTS];
let previewRequests = structuredClone(MOCK_HTTP_REQUESTS);
let previewEnvs = structuredClone(MOCK_ENVIRONMENTS);
let previewHistory = [...MOCK_HTTP_HISTORY];
let previewHosts = structuredClone(MOCK_HOSTS);
let previewRemoteSftp = structuredClone(MOCK_REMOTE_SFTP);
let previewConflict = structuredClone(MOCK_CONFLICT_FILE);
let previewRecipes = structuredClone(MOCK_DEPLOY_RECIPES);

export const riffwaveApi = {
  /* ==================== Workspace ==================== */
  async pickWorkspaceFolder(): Promise<string | null> {
    if (isTauriRuntime()) {
      const selected = await openDialog({ directory: true, multiple: false, title: "选择项目文件夹" });
      if (typeof selected === "string") return selected;
      return null;
    }
    return DEFAULT_WORKSPACE_PATH;
  },

  /* ==================== Bridge / Diagnostics ==================== */
  async listDiagnostics(): Promise<DiagnosticContext[]> {
    return callBackend("bridge_list_diagnostics", {}, () => []);
  },

  async pushDiagnostic(diag: DiagnosticContext): Promise<DiagnosticContext> {
    return callBackend("bridge_push_diagnostic", { diagnostic: diag }, () => diag);
  },

  /* ==================== AI Harness ==================== */
  async getGatewayStatus(): Promise<GatewayStatusDto> {
    return callBackend("harness_gateway_status", {}, () => ({ ...previewGateway }));
  },

  async toggleGateway(start: boolean, port?: number): Promise<GatewayStatusDto> {
    return callBackend("harness_toggle_gateway", { start, port: port ?? 17425 }, () => {
      previewGateway = {
        ...previewGateway,
        running: start,
        port: port ?? previewGateway.port,
        endpointUrl: `http://127.0.0.1:${port ?? previewGateway.port}`,
      };
      return { ...previewGateway };
    });
  },

  async listProviders(): Promise<ProviderConfigDto[]> {
    return callBackend("harness_list_providers", {}, () => [...previewProviders]);
  },

  async upsertProvider(input: UpsertProviderInput): Promise<ProviderConfigDto[]> {
    return callBackend("harness_upsert_provider", { input }, () => {
      const id = input.id ?? `prov-${Date.now()}`;
      const existing = previewProviders.find((p) => p.id === id);
      const masked = input.apiKey
        ? `${input.apiKey.slice(0, 6)}••••••${input.apiKey.slice(-4)}`
        : existing?.apiKeyMasked ?? "未配置密钥";
      const next: ProviderConfigDto = {
        id,
        name: input.name,
        protocol: input.protocol,
        baseUrl: input.baseUrl,
        apiKeyMasked: masked,
        hasApiKey: Boolean(input.apiKey || existing?.hasApiKey),
        defaultModel: input.defaultModel,
        modelAliases: existing?.modelAliases ?? {},
        priority: input.priority,
        enabled: input.enabled,
        avgLatencyMs: existing?.avgLatencyMs ?? 0,
        totalTokens: existing?.totalTokens ?? 0,
      };
      if (existing) {
        previewProviders = previewProviders.map((p) => (p.id === id ? next : p));
      } else {
        previewProviders = [...previewProviders, next];
      }
      return [...previewProviders];
    });
  },

  async detectLocalClis(): Promise<DetectedCliDto[]> {
    return callBackend("harness_detect_clis", {}, () => [...MOCK_DETECTED_CLIS]);
  },

  async sendAiPrompt(params: {
    workspacePath: string;
    prompt: string;
    providerId?: string;
    cliId?: string;
    useWorktree: boolean;
    diagnostic?: DiagnosticContext | null;
  }): Promise<{ reply: string; providerName: string; model: string; latencyMs: number; tokensUsed: number }> {
    return callBackend("harness_send_prompt", params, async () => {
      await new Promise((r) => setTimeout(r, 420));
      const prov = previewProviders.find((p) => p.id === params.providerId) ?? previewProviders[0];
      if (params.diagnostic) {
        return {
          providerName: prov.name,
          model: prov.defaultModel,
          latencyMs: 590,
          tokensUsed: 982,
          reply: `已收到来自 **${params.diagnostic.title}** 的诊断上下文，根因分析与修复方案如下：

### 根因定位
${params.diagnostic.summary}

### 建议修复补丁
\`\`\`rust
// 1. 增加连接池上限并设置显式超时，避免调用 unwrap() 导致进程 Panic
let pool = PgPoolOptions::new()
    .max_connections(40)
    .acquire_timeout(Duration::from_secs(5))
    .connect(&database_url)
    .await?;

// 2. 将错误转化为结构化响应返回而非 panic
let order = create_order_tx(&pool, payload).await.map_err(AppError::Database)?;
\`\`\`

${params.useWorktree ? "> 已在隔离 Git Worktree 中验证编译通过；你可以先创建 Shadow Checkpoint 再应用变更。" : "> 建议先点击右上角「安全存档」后再应用补丁。"}`,
        };
      }
      return {
        providerName: prov.name,
        model: prov.defaultModel,
        latencyMs: 472,
        tokensUsed: 614,
        reply: `已通过本地多协议网关 (\`${previewGateway.endpointUrl}\`) 路由至 **${prov.name} / ${prov.defaultModel}**${params.cliId ? `（由 ${params.cliId} CLI 驱动）` : ""}。

针对你的请求「${params.prompt.slice(0, 60)}${params.prompt.length > 60 ? "…" : ""}」，已分析当前工作区 \`${params.workspacePath}\`：

- 网关协议自动转换已启用，支持 Anthropic \`/v1/messages\` 与 OpenAI \`/v1/chat/completions\` 双向无感路由。
- ${params.useWorktree ? "Worktree 隔离模式已开启，不会污染主分支工作区。" : "当前直接在工作区执行，建议配合 Shadow Checkpoint 随时无损回滚。"}`,
      };
    });
  },

  /* ==================== Code & Diff ==================== */
  async buildFileTree(workspacePath: string, includeIgnored: boolean): Promise<FileTreeNode[]> {
    return callBackend("code_build_file_tree", { workspacePath, includeIgnored, maxDepth: 5 }, () => MOCK_FILE_TREE);
  },

  async readFileWindow(workspacePath: string, relativePath: string, startLine: number, limit: number): Promise<WindowedFileContent> {
    return callBackend("code_read_window", { workspacePath, relativePath, startLine, limit }, () =>
      getMockWindowedFile(relativePath, startLine, limit)
    );
  },

  async readFullFileText(workspacePath: string, relativePath: string, maxBytes = 2 * 1024 * 1024): Promise<FullFileText> {
    return callBackend("code_read_full_text", { workspacePath, relativePath, maxBytes }, () => {
      const w = getMockWindowedFile(relativePath, 1, 5000);
      if (w.isBinary) {
        throw new Error("二进制文件不支持直接文本编辑");
      }
      if (w.fileSize > maxBytes || w.totalLines > 5000) {
        throw new Error("大文件分片审阅模式为只读，避免截断");
      }
      return {
        path: w.path,
        content: w.lines.join("\n"),
        fileSize: w.fileSize,
        totalLines: w.totalLines,
        language: w.language,
      };
    });
  },

  async writeFileAtomic(workspacePath: string, relativePath: string, content: string): Promise<void> {
    return callBackend("code_write_file", { workspacePath, relativePath, content }, () => undefined);
  },

  async searchWorkspace(
    workspacePath: string,
    query: string,
    isRegex: boolean,
    caseSensitive: boolean,
    glob?: string
  ): Promise<SearchMatchItem[]> {
    return callBackend("code_search_workspace", { workspacePath, query, isRegex, caseSensitive, glob: glob || null }, () => {
      if (!query.trim()) return MOCK_SEARCH_MATCHES;
      const lower = query.toLowerCase();
      return MOCK_SEARCH_MATCHES.filter(
        (m) => m.lineText.toLowerCase().includes(lower) || m.path.toLowerCase().includes(lower)
      );
    });
  },

  async computeWordDiff(oldText: string, newText: string): Promise<WordDiffResult> {
    return callBackend("code_compute_diff", { oldText, newText }, () => MOCK_WORD_DIFF);
  },

  /* ==================== Git Pro ==================== */
  async gitStatus(workspacePath: string): Promise<GitRepoStatus> {
    return callBackend("git_status", { workspacePath }, () => structuredClone(previewGitStatus));
  },

  async gitCommitGraph(workspacePath: string, limit = 40, search?: string): Promise<GraphCommitNode[]> {
    return callBackend("git_commit_graph", { workspacePath, limit, search: search || null }, () => {
      if (!search?.trim()) return MOCK_COMMIT_GRAPH;
      const q = search.toLowerCase();
      return MOCK_COMMIT_GRAPH.filter(
        (c) =>
          c.subject.toLowerCase().includes(q) ||
          c.shortOid.toLowerCase().includes(q) ||
          c.author.toLowerCase().includes(q)
      );
    });
  },

  async gitFileDiff(workspacePath: string, filePath: string, staged: boolean): Promise<GitFileDiff> {
    return callBackend("git_file_diff", { workspacePath, filePath, staged }, () => {
      return (
        MOCK_GIT_DIFFS[filePath] ?? {
          path: filePath,
          staged,
          isBinary: false,
          additions: 2,
          deletions: 1,
          hunks: [
            {
              index: 0,
              header: "@@ -1,4 +1,5 @@",
              oldStart: 1,
              oldLines: 4,
              newStart: 1,
              newLines: 5,
              rawPatch: "",
              lines: [
                { kind: "context", oldLine: 1, newLine: 1, content: "// RiffWave diff preview" },
                { kind: "del", oldLine: 2, content: "const mode = 'legacy';" },
                { kind: "add", newLine: 2, content: "const mode = 'riffwave-pro';" },
                { kind: "add", newLine: 3, content: "export const ready = true;" },
              ],
            },
          ],
        }
      );
    });
  },

  async gitStageFile(workspacePath: string, filePath: string): Promise<GitRepoStatus> {
    return callBackend("git_stage_file", { workspacePath, filePath }, () => {
      previewGitStatus.files = previewGitStatus.files.map((f) =>
        f.path === filePath ? { ...f, stagedStatus: f.isUntracked ? "A" : "M", unstagedStatus: null, isUntracked: false } : f
      );
      return structuredClone(previewGitStatus);
    });
  },

  async gitUnstageFile(workspacePath: string, filePath: string): Promise<GitRepoStatus> {
    return callBackend("git_unstage_file", { workspacePath, filePath }, () => {
      previewGitStatus.files = previewGitStatus.files.map((f) =>
        f.path === filePath ? { ...f, stagedStatus: null, unstagedStatus: "M" } : f
      );
      return structuredClone(previewGitStatus);
    });
  },

  async gitStageHunk(workspacePath: string, filePath: string, hunkIndex: number, unstage = false): Promise<void> {
    return callBackend(unstage ? "git_unstage_hunk" : "git_stage_hunk", { workspacePath, filePath, hunkIndex }, () => undefined);
  },

  async gitDiscardFile(workspacePath: string, filePath: string): Promise<GitRepoStatus> {
    return callBackend("git_discard_file", { workspacePath, filePath }, () => {
      previewGitStatus.files = previewGitStatus.files.filter((f) => f.path !== filePath);
      return structuredClone(previewGitStatus);
    });
  },

  async gitCommit(workspacePath: string, message: string, amend: boolean): Promise<string> {
    return callBackend("git_commit", { workspacePath, message, amend }, () => {
      previewGitStatus.files = previewGitStatus.files.filter((f) => !f.stagedStatus);
      previewGitStatus.ahead += 1;
      return `commit ${Math.random().toString(16).slice(2, 9)}`;
    });
  },

  async gitCheckoutBranch(workspacePath: string, branchName: string, createNew = false): Promise<GitRepoStatus> {
    return callBackend("git_checkout_branch", { workspacePath, branchName, createNew }, () => {
      previewGitStatus.branch = branchName;
      if (createNew && !previewGitStatus.branches.some((b) => b.name === branchName)) {
        previewGitStatus.branches.unshift({
          name: branchName,
          isCurrent: true,
          isRemote: false,
          ahead: 0,
          behind: 0,
          tipOid: "a8f4c12",
        });
      }
      previewGitStatus.branches = previewGitStatus.branches.map((b) => ({
        ...b,
        isCurrent: b.name === branchName,
      }));
      return structuredClone(previewGitStatus);
    });
  },

  async gitRemoteAction(workspacePath: string, action: "fetch" | "pull" | "push"): Promise<string> {
    return callBackend("git_remote_action", { workspacePath, action }, async () => {
      await new Promise((r) => setTimeout(r, 320));
      if (action === "push") previewGitStatus.ahead = 0;
      if (action === "pull") previewGitStatus.behind = 0;
      return `${action.toUpperCase()} completed cleanly.`;
    });
  },

  async gitGetConflict(workspacePath: string, filePath: string): Promise<ConflictFileDto> {
    return callBackend("git_get_conflict", { workspacePath, filePath }, () => structuredClone(previewConflict));
  },

  async gitResolveConflict(workspacePath: string, filePath: string, resolvedContent: string): Promise<GitRepoStatus> {
    return callBackend("git_resolve_conflict", { workspacePath, filePath, resolvedContent }, () => {
      previewConflict = { ...previewConflict, mergedText: resolvedContent };
      previewGitStatus.files = previewGitStatus.files.map((f) =>
        f.path === filePath ? { ...f, isConflicted: false, stagedStatus: "M", unstagedStatus: null } : f
      );
      previewGitStatus.conflictCount = previewGitStatus.files.filter((f) => f.isConflicted).length;
      return structuredClone(previewGitStatus);
    });
  },

  async gitConflictDiagnostic(workspacePath: string, filePath: string): Promise<DiagnosticContext> {
    return callBackend("git_conflict_diagnostic", { workspacePath, filePath }, () => ({
      id: `diag-conflict-${Date.now()}`,
      source: "git_conflict",
      severity: "warning",
      title: `Git 3-Way 合并冲突：${filePath}`,
      summary: "当前分支增加了 keepalive 与步骤失败提前中止逻辑，目标分支增加了步骤耗时指标统计，两侧修改可无损融合。",
      createdAt: new Date().toLocaleTimeString(),
      filePath,
      metadata: {
        branch: previewGitStatus.branch,
        hunks: String(previewConflict.hunks.length),
      },
      rawExcerpt: `<<<<<<< HEAD\n${previewConflict.oursText}\n=======\n${previewConflict.theirsText}\n>>>>>>> origin/main`,
      suggestedPromptZh: `请解释 ${filePath} 中的 3-Way 合并冲突差异，并给出保留双方功能的最佳合并代码。`,
    }));
  },

  async gitRebasePlan(workspacePath: string, ontoRef: string): Promise<RebaseTodoItem[]> {
    return callBackend("git_rebase_plan", { workspacePath, ontoRef }, () => structuredClone(MOCK_REBASE_ITEMS));
  },

  async gitRunInteractiveRebase(workspacePath: string, ontoRef: string, items: RebaseTodoItem[]): Promise<string> {
    return callBackend("git_run_interactive_rebase", { workspacePath, ontoRef, items }, () => {
      const kept = items.filter((i) => i.action !== "drop").length;
      return `交互式变基完成：已应用 ${kept} 条提交指令（目标基线 ${ontoRef}）。`;
    });
  },

  async gitListCheckpoints(workspacePath: string): Promise<ShadowCheckpointDto[]> {
    return callBackend("git_list_checkpoints", { workspacePath }, () => [...previewCheckpoints]);
  },

  async gitCreateCheckpoint(workspacePath: string, label: string): Promise<ShadowCheckpointDto> {
    return callBackend("git_create_checkpoint", { workspacePath, label }, () => {
      const now = new Date();
      const created: ShadowCheckpointDto = {
        id: `chk-${Date.now()}`,
        refName: `refs/riffwave/checkpoints/${Date.now()}`,
        label: label || "快速安全存档",
        branch: previewGitStatus.branch,
        createdAt: now.toISOString().replace("T", " ").slice(0, 19),
        relativeTime: "刚刚",
        changedFiles: previewGitStatus.files.length,
        summary: `已保存 ${previewGitStatus.files.length} 个工作区变更文件（零污染 HEAD 与暂存区）`,
        treeOid: Math.random().toString(16).slice(2, 10),
      };
      previewCheckpoints = [created, ...previewCheckpoints];
      return created;
    });
  },

  async gitDiffCheckpoint(workspacePath: string, refName: string): Promise<string> {
    return callBackend("git_diff_checkpoint", { workspacePath, refName }, () => {
      return `diff --git a/crates/core-harness/src/gateway.rs b/crates/core-harness/src/gateway.rs
--- a/crates/core-harness/src/gateway.rs
+++ b/crates/core-harness/src/gateway.rs
@@ -26,7 +26,11 @@ async fn handle_anthropic_messages
-    for provider in candidates.take(1) {
+    for provider in candidates.into_iter().filter(|p| p.enabled) {
+        state.metrics.record_success(&provider.id, response.latency_ms, response.tokens);`;
    });
  },

  async gitRestoreCheckpoint(workspacePath: string, refName: string): Promise<string> {
    return callBackend("git_restore_checkpoint", { workspacePath, refName }, () => {
      return `已无损恢复工作区至安全存档 ${refName.split("/").pop()}（当前分支 HEAD 未被篡改）。`;
    });
  },

  /* ==================== API Lab ==================== */
  async httpLoadCollections(workspacePath: string): Promise<{
    requests: HttpRequestSpec[];
    environments: EnvironmentProfile[];
    history: HttpHistoryItem[];
  }> {
    return callBackend("http_load_collections", { workspacePath }, () => ({
      requests: structuredClone(previewRequests),
      environments: structuredClone(previewEnvs),
      history: [...previewHistory],
    }));
  },

  async httpSaveRequest(workspacePath: string, spec: HttpRequestSpec): Promise<HttpRequestSpec> {
    return callBackend("http_save_request", { workspacePath, spec }, () => {
      const exists = previewRequests.some((r) => r.id === spec.id);
      previewRequests = exists
        ? previewRequests.map((r) => (r.id === spec.id ? spec : r))
        : [...previewRequests, spec];
      return spec;
    });
  },

  async httpExecuteRequest(spec: HttpRequestSpec, env: EnvironmentProfile): Promise<HttpResponseSnapshot> {
    return callBackend("http_execute_request", { spec, env }, async () => {
      await new Promise((r) => setTimeout(r, 260));
      let resolvedUrl = spec.url;
      for (const [k, v] of Object.entries(env.variables)) {
        resolvedUrl = resolvedUrl.replaceAll(`{{${k}}}`, v);
      }

      const isErrorRoute = resolvedUrl.includes("/orders/checkout");
      if (isErrorRoute) {
        const bodyObj = {
          error: "INTERNAL_SERVER_ERROR",
          code: "DB_POOL_EXHAUSTED",
          message: "PoolTimedOut while locking inventory row for sku_id=rw-pro-annual",
          trace_id: "tr_01JH92K8V2M4P9",
          hint: "services/billing/src/checkout.rs:118",
        };
        const bodyPretty = JSON.stringify(bodyObj, null, 2);
        const diag: DiagnosticContext = {
          id: `diag-http-${Date.now()}`,
          source: "http_failure",
          severity: "error",
          title: `HTTP 500 异常：${spec.method} ${resolvedUrl}`,
          summary: "订单结算接口返回 500 DB_POOL_EXHAUSTED（数据库连接池耗尽，定位 services/billing/src/checkout.rs:118）。",
          createdAt: new Date().toLocaleTimeString(),
          filePath: "services/billing/src/checkout.rs",
          metadata: {
            method: spec.method,
            url: resolvedUrl,
            status: "500",
            trace_id: "tr_01JH92K8V2M4P9",
          },
          rawExcerpt: bodyPretty,
          suggestedPromptZh: `API 调试接口 ${spec.method} ${resolvedUrl} 返回 500 错误（DB_POOL_EXHAUSTED），请定位 services/billing/src/checkout.rs:118 并给出修复方案。`,
        };
        previewHistory = [
          { id: `h-${Date.now()}`, timestamp: new Date().toLocaleTimeString(), method: spec.method, url: resolvedUrl, status: 500, durationMs: 182 },
          ...previewHistory,
        ];
        return {
          status: 500,
          statusText: "Internal Server Error",
          durationMs: 182,
          sizeBytes: bodyPretty.length,
          contentType: "application/json; charset=utf-8",
          headers: [
            { key: "content-type", value: "application/json; charset=utf-8" },
            { key: "x-trace-id", value: "tr_01JH92K8V2M4P9" },
            { key: "x-powered-by", value: "riffwave-billing" },
          ],
          bodyRaw: JSON.stringify(bodyObj),
          bodyPretty,
          diagnostic: diag,
        };
      }

      const okObj = resolvedUrl.includes("/models")
        ? {
            object: "list",
            data: previewProviders.map((p) => ({
              id: p.defaultModel,
              provider: p.name,
              protocol: p.protocol,
              enabled: p.enabled,
            })),
          }
        : {
            status: "ok",
            gateway: "riffwave-core-harness",
            uptime_sec: 18420,
            active_providers: previewProviders.filter((p) => p.enabled).length,
          };
      const bodyPretty = JSON.stringify(okObj, null, 2);
      previewHistory = [
        { id: `h-${Date.now()}`, timestamp: new Date().toLocaleTimeString(), method: spec.method, url: resolvedUrl, status: 200, durationMs: 11 },
        ...previewHistory,
      ];
      return {
        status: 200,
        statusText: "OK",
        durationMs: 11,
        sizeBytes: bodyPretty.length,
        contentType: "application/json",
        headers: [
          { key: "content-type", value: "application/json" },
          { key: "x-riffwave-gateway", value: "127.0.0.1:17425" },
        ],
        bodyRaw: JSON.stringify(okObj),
        bodyPretty,
      };
    });
  },

  async httpDiscoverRoutes(workspacePath: string): Promise<DiscoveredRoute[]> {
    return callBackend("http_discover_routes", { workspacePath }, () => [...MOCK_DISCOVERED_ROUTES]);
  },

  /* ==================== Deploy & Ops ==================== */
  async opsListHosts(): Promise<HostProfileDto[]> {
    return callBackend("ops_list_hosts", {}, () => structuredClone(previewHosts));
  },

  async opsSaveHost(host: HostProfileDto): Promise<HostProfileDto[]> {
    return callBackend("ops_save_host", { host }, () => {
      const exists = previewHosts.some((h) => h.id === host.id);
      previewHosts = exists ? previewHosts.map((h) => (h.id === host.id ? host : h)) : [...previewHosts, host];
      return structuredClone(previewHosts);
    });
  },

  async opsFetchMetrics(hostId: string): Promise<HostMetricsDto> {
    return callBackend("ops_fetch_metrics", { hostId }, () => {
      const base = MOCK_HOST_METRICS[hostId] ?? MOCK_HOST_METRICS["host-sg-prod"];
      const jitter = Math.round((Math.random() - 0.5) * 4 * 10) / 10;
      const cpu = Math.max(4, Math.min(98, Number((base.cpuUsagePercent + jitter).toFixed(1))));
      return {
        ...base,
        collectedAt: new Date().toLocaleTimeString(),
        cpuUsagePercent: cpu,
        cpuHistory: [...base.cpuHistory.slice(1), Math.round(cpu)],
      };
    });
  },

  async opsExecSsh(hostId: string, command: string): Promise<SshExecResult> {
    return callBackend("ops_exec_ssh", { hostId, command }, async () => {
      await new Promise((r) => setTimeout(r, 220));
      const ts = new Date().toLocaleTimeString();
      if (command.trim().startsWith("docker ps")) {
        return {
          command,
          stdout: "NAMES               STATUS                        PORTS\nriffwave-api        Up 12 days (healthy)          0.0.0.0:8080->8080/tcp\nriffwave-gateway    Up 12 days (healthy)          127.0.0.1:17425->17425/tcp\nbilling-worker      Restarting (1) 18 seconds ago -",
          stderr: "",
          exitCode: 0,
          durationMs: 142,
          timestamp: ts,
        };
      }
      if (command.trim().startsWith("uname") || command.trim().startsWith("uptime")) {
        return {
          command,
          stdout: "Linux sg-prod-01 6.8.0-49-generic x86_64 | up 42 days, 11:18, load average: 0.84, 0.92, 0.78",
          stderr: "",
          exitCode: 0,
          durationMs: 68,
          timestamp: ts,
        };
      }
      return {
        command,
        stdout: `[${hostId}] $ ${command}\nExecuted cleanly via pure-Rust russh session.`,
        stderr: "",
        exitCode: 0,
        durationMs: 95,
        timestamp: ts,
      };
    });
  },

  async opsTailLogs(hostId: string, service: string, lines = 40): Promise<LogStreamLine[]> {
    return callBackend("ops_tail_logs", { hostId, service, lines }, () => {
      if (!service || service === "all") return MOCK_LOG_STREAM;
      return MOCK_LOG_STREAM.filter((l) => l.service === service);
    });
  },

  async opsLogToDiagnostic(hostName: string, service: string, excerpt: string): Promise<DiagnosticContext> {
    return callBackend("ops_log_to_diagnostic", { hostName, service, excerpt }, () => ({
      id: `diag-ops-${Date.now()}`,
      source: "ops_log_error",
      severity: "critical",
      title: `服务器线上报错：${hostName} / ${service}`,
      summary: `检测到 ${service} 服务日志中出现高危异常（数据库连接池超时并触发进程 Panic），建议检查连接池参数与错误传播处理。`,
      createdAt: new Date().toLocaleTimeString(),
      filePath: "services/billing/src/checkout.rs",
      metadata: {
        server: hostName,
        service,
      },
      rawExcerpt: excerpt,
      suggestedPromptZh: `生产服务器 ${hostName} 的 ${service} 服务出现如下报错日志，请分析根因并给出安全修复代码：\n\n${excerpt}`,
    }));
  },

  async opsListRemoteDir(hostId: string, remotePath: string): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_list", { hostId, remotePath }, () => structuredClone(previewRemoteSftp));
  },

  async opsSftpMkdir(hostId: string, remotePath: string): Promise<SftpEntry[]> {
    return callBackend("ops_sftp_mkdir", { hostId, remotePath }, () => {
      const name = remotePath.split("/").filter(Boolean).pop() ?? "new-dir";
      previewRemoteSftp = [
        { name, path: remotePath, isDir: true, size: 4096, permissions: "drwxr-xr-x", modifiedAt: "刚刚" },
        ...previewRemoteSftp,
      ];
      return structuredClone(previewRemoteSftp);
    });
  },

  async opsSftpUpload(
    hostId: string,
    workspacePath: string,
    localRelativePath: string,
    remotePath: string
  ): Promise<TransferSummary> {
    return callBackend(
      "ops_sftp_upload",
      { hostId, workspacePath, localRelativePath, remotePath },
      () => {
        const name = remotePath.split("/").filter(Boolean).pop() ?? localRelativePath;
        if (!previewRemoteSftp.some((e) => e.path === remotePath)) {
          previewRemoteSftp = [
            { name, path: remotePath, isDir: false, size: 2048, permissions: "-rw-r--r--", modifiedAt: "刚刚" },
            ...previewRemoteSftp,
          ];
        }
        return {
          localPath: localRelativePath,
          remotePath,
          bytesTransferred: 2048,
          durationMs: 42,
        };
      }
    );
  },

  async opsSftpDownload(
    hostId: string,
    remotePath: string,
    workspacePath: string,
    localRelativePath: string
  ): Promise<TransferSummary> {
    return callBackend(
      "ops_sftp_download",
      { hostId, remotePath, workspacePath, localRelativePath },
      () => ({
        localPath: localRelativePath,
        remotePath,
        bytesTransferred: 3284,
        durationMs: 36,
      })
    );
  },

  async opsListRecipes(): Promise<DeployRecipeDto[]> {
    return callBackend("ops_list_recipes", {}, () => structuredClone(previewRecipes));
  },

  async opsRunRecipe(recipeId: string): Promise<DeployRecipeDto> {
    return callBackend("ops_run_recipe", { recipeId }, async () => {
      await new Promise((r) => setTimeout(r, 480));
      const found = previewRecipes.find((r) => r.id === recipeId) ?? previewRecipes[0];
      const completed: DeployRecipeDto = {
        ...found,
        steps: found.steps.map((s) => ({
          ...s,
          status: "success",
          output: `OK (exit 0) — ${s.command}`,
        })),
      };
      previewRecipes = previewRecipes.map((r) => (r.id === completed.id ? completed : r));
      return completed;
    });
  },
};
