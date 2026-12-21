import type {
  ChatMessage,
  ConflictFileDto,
  DeployRecipeDto,
  DetectedCliDto,
  DiscoveredRoute,
  EnvironmentProfile,
  FileTreeNode,
  GatewayStatusDto,
  GitFileDiff,
  GitRepoStatus,
  GraphCommitNode,
  HostMetricsDto,
  HostProfileDto,
  HttpHistoryItem,
  HttpRequestSpec,
  LogStreamLine,
  ProviderConfigDto,
  RebaseTodoItem,
  SearchMatchItem,
  SessionChangedFile,
  SftpEntry,
  ShadowCheckpointDto,
  WindowedFileContent,
  WordDiffResult,
} from "@/types/riffwave";

export const DEFAULT_WORKSPACE_PATH = "D:\\Desktop\\riffwave\\desktop";

export const MOCK_GATEWAY_STATUS: GatewayStatusDto = {
  running: true,
  host: "127.0.0.1",
  port: 17425,
  endpointUrl: "http://127.0.0.1:17425",
  activeProviderId: "prov-anthropic-main",
  requestsServed: 142,
  failoverEvents: 2,
  avgLatencyMs: 684,
  totalTokens: 318_420,
};

export const MOCK_PROVIDERS: ProviderConfigDto[] = [
  {
    id: "prov-anthropic-main",
    name: "Anthropic Primary",
    protocol: "anthropic_messages",
    baseUrl: "https://api.anthropic.com",
    apiKeyMasked: "sk-ant-api03-••••••9xK2",
    hasApiKey: true,
    defaultModel: "claude-sonnet-4-20250514",
    modelAliases: { "claude-3-7-sonnet": "claude-sonnet-4-20250514" },
    priority: 1,
    enabled: true,
    avgLatencyMs: 612,
    totalTokens: 196_800,
    failoverGroup: "coding-primary",
  },
  {
    id: "prov-openai-codex",
    name: "OpenAI Responses",
    protocol: "openai_responses",
    baseUrl: "https://api.openai.com/v1",
    apiKeyMasked: "sk-proj-••••••4mQp",
    hasApiKey: true,
    defaultModel: "gpt-4.1",
    modelAliases: { "o4-mini": "gpt-4.1-mini" },
    priority: 2,
    enabled: true,
    avgLatencyMs: 745,
    totalTokens: 84_320,
    failoverGroup: "coding-primary",
  },
  {
    id: "prov-gemini-flash",
    name: "Gemini 2.5 Pro",
    protocol: "gemini_generate",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    apiKeyMasked: "AIzaSy••••••7vLw",
    hasApiKey: true,
    defaultModel: "gemini-2.5-pro",
    modelAliases: {},
    priority: 3,
    enabled: true,
    avgLatencyMs: 530,
    totalTokens: 37_300,
    failoverGroup: "coding-primary",
  },
  {
    id: "prov-custom-deepseek",
    name: "DeepSeek Relay (Custom)",
    protocol: "openai_chat",
    baseUrl: "https://api.deepseek.com/v1",
    apiKeyMasked: "未配置密钥",
    hasApiKey: false,
    defaultModel: "deepseek-reasoner",
    modelAliases: {},
    priority: 4,
    enabled: false,
    avgLatencyMs: 0,
    totalTokens: 0,
    failoverGroup: "fallback",
  },
];

export const MOCK_DETECTED_CLIS: DetectedCliDto[] = [
  {
    id: "claude",
    name: "Claude Code",
    command: "claude",
    installed: true,
    path: "C:\\Users\\Dev\\AppData\\Roaming\\npm\\claude.cmd",
    version: "1.0.38",
    protocolTarget: "anthropic",
  },
  {
    id: "codex",
    name: "Codex CLI",
    command: "codex",
    installed: true,
    path: "C:\\Users\\Dev\\AppData\\Roaming\\npm\\codex.cmd",
    version: "0.24.0",
    protocolTarget: "openai",
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    command: "codebuddy",
    installed: false,
    protocolTarget: "openai",
  },
];

export const MOCK_CHAT_MESSAGES: ChatMessage[] = [
  {
    id: "msg-1",
    role: "user",
    content: "检查 `core-harness` 协议转换层的 SSE 流式转发逻辑，确保 Anthropic 与 OpenAI 格式切换时不会丢弃最后一条 `message_stop` 事件。",
    timestamp: "14:18:04",
  },
  {
    id: "msg-2",
    role: "assistant",
    providerName: "Anthropic Primary",
    model: "claude-sonnet-4-20250514",
    cliTarget: "Claude Code · Worktree",
    latencyMs: 642,
    tokensUsed: 1248,
    timestamp: "14:18:09",
    content: `已完成检查并定位到两处边界问题：

1. **上游提前关闭流**：当 OpenAI 兼容网关返回 \`[DONE]\` 但未携带 \`finish_reason\` 时，翻译器直接结束流而未补发 \`message_delta\` + \`message_stop\`。
2. **故障切换保护**：429/503 重试前已自动建立 Shadow Checkpoint，确保当前改动无损。

\`\`\`rust
pub fn flush_anthropic_stop(tx: &mut Vec<String>, stop_reason: &str) {
    tx.push(format!(
        "event: message_delta\\ndata: {{\\"type\\":\\"message_delta\\",\\"delta\\":{{\\"stop_reason\\":\\"{stop_reason}\\"}}}}\\n\\n"
    ));
    tx.push("event: message_stop\\ndata: {\\"type\\":\\"message_stop\\"}\\n\\n".into());
}
\`\`\`

已同步更新单元测试并在工作树验证通过，你可以在右侧面板查看变更文件或一键创建安全存档。`,
  },
];

export const MOCK_SESSION_CHANGED_FILES: SessionChangedFile[] = [
  {
    path: "crates/core-harness/src/gateway.rs",
    status: "modified",
    additions: 34,
    deletions: 9,
    previewPatch: `@@ -214,6 +214,12 @@ async fn translate_openai_sse(...) {
+    if !sent_stop {
+        flush_anthropic_stop(&mut out, "end_turn");
+    }
     Ok(out)`,
  },
  {
    path: "crates/core-git/src/checkpoints.rs",
    status: "modified",
    additions: 18,
    deletions: 4,
    previewPatch: `@@ -88,4 +88,8 @@ pub fn create_shadow_checkpoint(...) {
+    cmd.env("GIT_INDEX_FILE", &temp_index);
     // Never mutates HEAD or user's staged index`,
  },
  {
    path: "src/components/workspaces/GitProWorkspace.tsx",
    status: "added",
    additions: 248,
    deletions: 0,
    previewPatch: `+ export function GitProWorkspace() { ... }`,
  },
];

export const MOCK_FILE_TREE: FileTreeNode[] = [
  {
    name: "crates",
    path: "crates",
    isDir: true,
    size: 0,
    children: [
      {
        name: "core-bridge",
        path: "crates/core-bridge",
        isDir: true,
        size: 0,
        children: [
          { name: "Cargo.toml", path: "crates/core-bridge/Cargo.toml", isDir: false, size: 420, language: "toml" },
          { name: "src/lib.rs", path: "crates/core-bridge/src/lib.rs", isDir: false, size: 5120, language: "rust" },
        ],
      },
      {
        name: "core-git",
        path: "crates/core-git",
        isDir: true,
        size: 0,
        children: [
          { name: "Cargo.toml", path: "crates/core-git/Cargo.toml", isDir: false, size: 680, language: "toml" },
          { name: "src/lib.rs", path: "crates/core-git/src/lib.rs", isDir: false, size: 8420, language: "rust" },
          { name: "src/graph.rs", path: "crates/core-git/src/graph.rs", isDir: false, size: 11240, language: "rust" },
          { name: "src/checkpoints.rs", path: "crates/core-git/src/checkpoints.rs", isDir: false, size: 6890, language: "rust" },
        ],
      },
      {
        name: "core-harness",
        path: "crates/core-harness",
        isDir: true,
        size: 0,
        children: [
          { name: "src/gateway.rs", path: "crates/core-harness/src/gateway.rs", isDir: false, size: 16420, language: "rust" },
          { name: "src/cli.rs", path: "crates/core-harness/src/cli.rs", isDir: false, size: 9310, language: "rust" },
        ],
      },
      {
        name: "core-code",
        path: "crates/core-code",
        isDir: true,
        size: 0,
        children: [
          { name: "src/lib.rs", path: "crates/core-code/src/lib.rs", isDir: false, size: 12800, language: "rust" },
        ],
      },
      {
        name: "core-http",
        path: "crates/core-http",
        isDir: true,
        size: 0,
        children: [
          { name: "src/lib.rs", path: "crates/core-http/src/lib.rs", isDir: false, size: 10940, language: "rust" },
        ],
      },
      {
        name: "core-ops",
        path: "crates/core-ops",
        isDir: true,
        size: 0,
        children: [
          { name: "src/lib.rs", path: "crates/core-ops/src/lib.rs", isDir: false, size: 14110, language: "rust" },
        ],
      },
    ],
  },
  {
    name: "logs",
    path: "logs",
    isDir: true,
    size: 0,
    children: [
      { name: "prod-gateway-128mb.log", path: "logs/prod-gateway-128mb.log", isDir: false, size: 134_217_728, language: "log" },
    ],
  },
  {
    name: ".riffwave",
    path: ".riffwave",
    isDir: true,
    size: 0,
    children: [
      { name: "api/orders.toml", path: ".riffwave/api/orders.toml", isDir: false, size: 940, language: "toml" },
      { name: "api/gateway.toml", path: ".riffwave/api/gateway.toml", isDir: false, size: 612, language: "toml" },
    ],
  },
  { name: "Cargo.toml", path: "Cargo.toml", isDir: false, size: 460, language: "toml" },
  { name: "README.md", path: "README.md", isDir: false, size: 1065, language: "markdown" },
];

export const MOCK_CODE_FILES: Record<string, { language: string; lines: string[]; fileSize: number; totalLines?: number }> = {
  "crates/core-harness/src/gateway.rs": {
    language: "rust",
    fileSize: 16420,
    lines: [
      "use axum::{extract::State, http::StatusCode, response::IntoResponse, routing::post, Json, Router};",
      "use core_bridge::{DiagnosticContext, DiagnosticSeverity};",
      "use serde::{Deserialize, Serialize};",
      "use std::sync::Arc;",
      "",
      "/// Local Multi-Protocol AI Gateway (Anthropic <-> OpenAI <-> Gemini)",
      "/// Zero-config failover & SSE stream translation on 127.0.0.1:17425",
      "pub struct GatewayState {",
      "    pub router: Arc<ProviderRouter>,",
      "    pub metrics: Arc<GatewayMetrics>,",
      "}",
      "",
      "pub fn build_gateway_router(state: Arc<GatewayState>) -> Router {",
      "    Router::new()",
      "        .route(\"/v1/messages\", post(handle_anthropic_messages))",
      "        .route(\"/v1/chat/completions\", post(handle_openai_chat))",
      "        .route(\"/v1/models\", axum::routing::get(handle_list_models))",
      "        .route(\"/health\", axum::routing::get(handle_health))",
      "        .with_state(state)",
      "}",
      "",
      "async fn handle_anthropic_messages(",
      "    State(state): State<Arc<GatewayState>>,",
      "    Json(payload): Json<AnthropicMessageRequest>,",
      ") -> impl IntoResponse {",
      "    let candidates = state.router.ordered_candidates(&payload.model);",
      "    for provider in candidates {",
      "        match forward_with_translation(&provider, &payload).await {",
      "            Ok(response) => {",
      "                state.metrics.record_success(&provider.id, response.latency_ms, response.tokens);",
      "                return (StatusCode::OK, response.into_axum_body()).into_response();",
      "            }",
      "            Err(err) if err.is_retryable_status() => {",
      "                // Automatic 429/5xx failover to next configured provider",
      "                state.metrics.record_failover(&provider.id);",
      "                continue;",
      "            }",
      "            Err(err) => return err.into_response(),",
      "        }",
      "    }",
      "    (StatusCode::SERVICE_UNAVAILABLE, \"All providers exhausted\").into_response()",
      "}",
    ],
  },
  "crates/core-git/src/checkpoints.rs": {
    language: "rust",
    fileSize: 6890,
    lines: [
      "use std::path::Path;",
      "use std::process::Command;",
      "",
      "/// Create a zero-pollution AI Shadow Checkpoint under refs/riffwave/checkpoints/*",
      "/// Uses an isolated temporary GIT_INDEX_FILE so HEAD and user's staging index stay untouched.",
      "pub fn create_shadow_checkpoint(repo: &Path, label: &str) -> Result<ShadowCheckpoint, GitError> {",
      "    let temp_index = std::env::temp_dir().join(format!(\"rw-idx-{}.idx\", uuid::Uuid::new_v4()));",
      "    run_git_with_index(repo, &temp_index, &[\"add\", \"-A\"])?;",
      "    let tree_oid = run_git_with_index(repo, &temp_index, &[\"write-tree\"])?;",
      "    let head_oid = resolve_head_oid(repo)?;",
      "    let commit_oid = run_git(repo, &[\"commit-tree\", &tree_oid, \"-p\", &head_oid, \"-m\", label])?;",
      "    let ref_name = format!(\"refs/riffwave/checkpoints/{}\", chrono::Utc::now().timestamp_millis());",
      "    run_git(repo, &[\"update-ref\", &ref_name, &commit_oid])?;",
      "    let _ = std::fs::remove_file(&temp_index);",
      "    Ok(ShadowCheckpoint::new(ref_name, label, tree_oid))",
      "}",
    ],
  },
  "logs/prod-gateway-128mb.log": {
    language: "log",
    fileSize: 134_217_728,
    totalLines: 842_190,
    lines: [],
  },
};

export function getMockWindowedFile(path: string, startLine: number, limit: number): WindowedFileContent {
  if (path === "logs/prod-gateway-128mb.log") {
    const totalLines = 842_190;
    const clampedStart = Math.max(1, Math.min(startLine, totalLines));
    const count = Math.min(limit, totalLines - clampedStart + 1);
    const lines: string[] = [];
    for (let i = 0; i < count; i++) {
      const ln = clampedStart + i;
      if (ln % 37 === 0) {
        lines.push(`2026-12-21T08:42:${String(ln % 60).padStart(2, "0")}.412Z ERROR [gateway::failover] upstream 503 on provider=openai-eu req_id=rw_${ln} -> switching to anthropic-primary`);
      } else if (ln % 13 === 0) {
        lines.push(`2026-12-21T08:42:${String(ln % 60).padStart(2, "0")}.108Z WARN  [sse::bridge] slow token delta latency=1420ms req_id=rw_${ln}`);
      } else {
        lines.push(`2026-12-21T08:42:${String(ln % 60).padStart(2, "0")}.019Z INFO  [gateway::http] POST /v1/messages 200 OK tokens=${240 + (ln % 900)} latency=${310 + (ln % 420)}ms`);
      }
    }
    return {
      path,
      totalLines,
      startLine: clampedStart,
      limit,
      fileSize: 134_217_728,
      isBinary: false,
      language: "log",
      lines,
    };
  }

  const found = MOCK_CODE_FILES[path] ?? MOCK_CODE_FILES["crates/core-harness/src/gateway.rs"];
  const totalLines = found.lines.length;
  const clampedStart = Math.max(1, Math.min(startLine, Math.max(1, totalLines)));
  return {
    path,
    totalLines,
    startLine: clampedStart,
    limit,
    fileSize: found.fileSize,
    isBinary: false,
    language: found.language,
    lines: found.lines.slice(clampedStart - 1, clampedStart - 1 + limit),
  };
}

export const MOCK_SEARCH_MATCHES: SearchMatchItem[] = [
  {
    path: "crates/core-harness/src/gateway.rs",
    lineNumber: 33,
    lineText: "            Err(err) if err.is_retryable_status() => {",
    matchRanges: [[32, 51]],
  },
  {
    path: "crates/core-harness/src/gateway.rs",
    lineNumber: 35,
    lineText: "                state.metrics.record_failover(&provider.id);",
    matchRanges: [[30, 45]],
  },
  {
    path: "crates/core-git/src/checkpoints.rs",
    lineNumber: 6,
    lineText: "pub fn create_shadow_checkpoint(repo: &Path, label: &str) -> Result<ShadowCheckpoint, GitError> {",
    matchRanges: [[7, 31]],
  },
];

export const MOCK_WORD_DIFF: WordDiffResult = {
  additions: 5,
  deletions: 3,
  hunks: [
    {
      header: "@@ -26,9 +26,11 @@ async fn handle_anthropic_messages",
      oldStart: 26,
      newStart: 26,
      lines: [
        { kind: "context", oldLine: 26, newLine: 26, spans: [{ text: "    let candidates = state.router.ordered_candidates(&payload.model);", emphasized: false }] },
        {
          kind: "removed",
          oldLine: 27,
          spans: [
            { text: "    for provider in candidates ", emphasized: false },
            { text: ".take(1)", emphasized: true },
            { text: " {", emphasized: false },
          ],
        },
        {
          kind: "added",
          newLine: 27,
          spans: [
            { text: "    for provider in candidates", emphasized: false },
            { text: ".into_iter().filter(|p| p.enabled)", emphasized: true },
            { text: " {", emphasized: false },
          ],
        },
        { kind: "context", oldLine: 28, newLine: 28, spans: [{ text: "        match forward_with_translation(&provider, &payload).await {", emphasized: false }] },
        {
          kind: "removed",
          oldLine: 29,
          spans: [
            { text: "            Ok(res) => return (StatusCode::OK, ", emphasized: false },
            { text: "Json(res)", emphasized: true },
            { text: ").into_response(),", emphasized: false },
          ],
        },
        {
          kind: "added",
          newLine: 29,
          spans: [
            { text: "            Ok(res) => {", emphasized: false },
          ],
        },
        {
          kind: "added",
          newLine: 30,
          spans: [
            { text: "                state.metrics.record_success(&provider.id, res.latency_ms, res.tokens);", emphasized: true },
          ],
        },
        {
          kind: "added",
          newLine: 31,
          spans: [
            { text: "                return (StatusCode::OK, ", emphasized: false },
            { text: "res.into_axum_body()", emphasized: true },
            { text: ").into_response();", emphasized: false },
          ],
        },
        { kind: "added", newLine: 32, spans: [{ text: "            }", emphasized: false }] },
        {
          kind: "removed",
          oldLine: 30,
          spans: [
            { text: "            Err(err) => return (StatusCode::", emphasized: false },
            { text: "INTERNAL_SERVER_ERROR", emphasized: true },
            { text: ", err.to_string()).into_response(),", emphasized: false },
          ],
        },
        {
          kind: "added",
          newLine: 33,
          spans: [
            { text: "            Err(err) if err.is_retryable_status() => { state.metrics.record_failover(&provider.id); continue; }", emphasized: true },
          ],
        },
      ],
    },
  ],
};

export const MOCK_GIT_STATUS: GitRepoStatus = {
  repoRoot: DEFAULT_WORKSPACE_PATH,
  branch: "feat/workbench-v2",
  detached: false,
  upstream: "origin/feat/workbench-v2",
  ahead: 3,
  behind: 1,
  conflictCount: 1,
  files: [
    { path: "crates/core-harness/src/gateway.rs", stagedStatus: "M", unstagedStatus: "M", isUntracked: false, isConflicted: false, changelist: "核心网关与路由" },
    { path: "crates/core-git/src/checkpoints.rs", stagedStatus: "M", unstagedStatus: null, isUntracked: false, isConflicted: false, changelist: "核心网关与路由" },
    { path: "crates/core-http/src/router_scan.rs", stagedStatus: null, unstagedStatus: "M", isUntracked: false, isConflicted: false, changelist: "接口自动发现" },
    { path: "src/components/workspaces/GitProWorkspace.tsx", stagedStatus: null, unstagedStatus: null, isUntracked: true, isConflicted: false, changelist: "默认变更集" },
    { path: "crates/core-ops/src/deploy.rs", stagedStatus: "U", unstagedStatus: "U", isUntracked: false, isConflicted: true, changelist: "待合并冲突" },
  ],
  branches: [
    { name: "feat/workbench-v2", isCurrent: true, isRemote: false, upstream: "origin/feat/workbench-v2", ahead: 3, behind: 1, tipOid: "a8f4c12" },
    { name: "main", isCurrent: false, isRemote: false, upstream: "origin/main", ahead: 0, behind: 0, tipOid: "7d3e9b1" },
    { name: "fix/sse-flush", isCurrent: false, isRemote: false, ahead: 2, behind: 0, tipOid: "c19b4e0" },
    { name: "origin/main", isCurrent: false, isRemote: true, ahead: 0, behind: 0, tipOid: "7d3e9b1" },
  ],
  stashes: [
    { index: 0, message: "WIP: 调试 SFTP 双栏拖拽上传进度条", branch: "feat/workbench-v2", timestamp: "2 小时前" },
    { index: 1, message: "实验性 OpenAI Responses 流式解析器", branch: "main", timestamp: "昨天" },
  ],
};

export const MOCK_COMMIT_GRAPH: GraphCommitNode[] = [
  {
    oid: "a8f4c12e9b34d1109e2f30a451c20b98e120f4a1",
    shortOid: "a8f4c12",
    parents: ["e32d189a"],
    refs: [
      { name: "HEAD", kind: "head" },
      { name: "feat/workbench-v2", kind: "local" },
    ],
    author: "YanSen",
    email: "yansen@riffwave.top",
    timestamp: "2026-12-21 15:42",
    relativeTime: "14 分钟前",
    subject: "feat(harness): add Anthropic <-> OpenAI SSE failover bridge",
    body: "Ensures message_stop is always emitted when upstream terminates early.",
    lane: 0,
    colorIndex: 0,
    parentEdges: [{ fromLane: 0, toLane: 0, parentOid: "e32d189a", colorIndex: 0 }],
    changedFiles: [
      { path: "crates/core-harness/src/gateway.rs", status: "M", additions: 68, deletions: 14 },
      { path: "crates/core-harness/tests/failover.rs", status: "A", additions: 112, deletions: 0 },
    ],
  },
  {
    oid: "e32d189a7c220144bc1928fe9a3c41289f0044b2",
    shortOid: "e32d189",
    parents: ["7d3e9b1f", "c19b4e0d"],
    refs: [],
    author: "YanSen",
    email: "yansen@riffwave.top",
    timestamp: "2026-12-21 14:25",
    relativeTime: "1 小时前",
    subject: "merge: integrate fix/sse-flush into feat/workbench-v2",
    body: "Clean merge of SSE token streaming improvements.",
    lane: 0,
    colorIndex: 0,
    parentEdges: [
      { fromLane: 0, toLane: 0, parentOid: "7d3e9b1f", colorIndex: 0 },
      { fromLane: 0, toLane: 1, parentOid: "c19b4e0d", colorIndex: 1 },
    ],
    changedFiles: [
      { path: "crates/core-harness/src/stream.rs", status: "M", additions: 42, deletions: 11 },
    ],
  },
  {
    oid: "c19b4e0d814f9031ad7c6610ee4a12937c8b1123",
    shortOid: "c19b4e0",
    parents: ["9b120e4a"],
    refs: [{ name: "fix/sse-flush", kind: "local" }],
    author: "Claude Code",
    email: "agent@riffwave.top",
    timestamp: "2026-12-21 13:50",
    relativeTime: "2 小时前",
    subject: "fix(stream): flush final delta frame on EOF",
    body: "Avoids dangling client connections on abrupt EOF.",
    lane: 1,
    colorIndex: 1,
    parentEdges: [{ fromLane: 1, toLane: 0, parentOid: "9b120e4a", colorIndex: 1 }],
    changedFiles: [
      { path: "crates/core-harness/src/stream.rs", status: "M", additions: 24, deletions: 5 },
    ],
  },
  {
    oid: "7d3e9b1f009a8124be119c8e73a109c2b5d198a0",
    shortOid: "7d3e9b1",
    parents: ["9b120e4a", "4a77c21e"],
    refs: [
      { name: "main", kind: "local" },
      { name: "origin/main", kind: "remote" },
      { name: "v0.1.0-alpha", kind: "tag" },
    ],
    author: "YanSen",
    email: "yansen@riffwave.top",
    timestamp: "2026-12-21 11:18",
    relativeTime: "4 小时前",
    subject: "feat(git): implement zero-pollution AI Shadow Checkpoints",
    body: "Snapshots working tree to refs/riffwave/checkpoints/* via temp GIT_INDEX_FILE.",
    lane: 0,
    colorIndex: 0,
    parentEdges: [
      { fromLane: 0, toLane: 0, parentOid: "9b120e4a", colorIndex: 0 },
      { fromLane: 0, toLane: 2, parentOid: "4a77c21e", colorIndex: 2 },
    ],
    changedFiles: [
      { path: "crates/core-git/src/checkpoints.rs", status: "A", additions: 196, deletions: 0 },
    ],
  },
  {
    oid: "4a77c21e6612bc880194de3a29c18a760b2e19c3",
    shortOid: "4a77c21",
    parents: ["9b120e4a"],
    refs: [],
    author: "YanSen",
    email: "yansen@riffwave.top",
    timestamp: "2026-12-21 09:40",
    relativeTime: "6 小时前",
    subject: "feat(ops): add agentless /proc/stat & docker ps probe parser",
    body: "Pure Rust SSH metrics parser with full offline unit test coverage.",
    lane: 2,
    colorIndex: 2,
    parentEdges: [{ fromLane: 2, toLane: 0, parentOid: "9b120e4a", colorIndex: 2 }],
    changedFiles: [
      { path: "crates/core-ops/src/metrics.rs", status: "A", additions: 214, deletions: 0 },
    ],
  },
  {
    oid: "9b120e4a3184ef09c27182aa940b11cd847e92a1",
    shortOid: "9b120e4",
    parents: [],
    refs: [],
    author: "YanSen",
    email: "yansen@riffwave.top",
    timestamp: "2026-12-20 21:05",
    relativeTime: "昨天",
    subject: "chore(workspace): initialize 6 core Rust crates with unsafe_code=forbid",
    body: "Bootstraps core-bridge, core-harness, core-git, core-code, core-http, core-ops.",
    lane: 0,
    colorIndex: 0,
    parentEdges: [],
    changedFiles: [
      { path: "Cargo.toml", status: "A", additions: 20, deletions: 0 },
    ],
  },
];

export const MOCK_GIT_DIFFS: Record<string, GitFileDiff> = {
  "crates/core-harness/src/gateway.rs": {
    path: "crates/core-harness/src/gateway.rs",
    staged: false,
    isBinary: false,
    additions: 8,
    deletions: 2,
    hunks: [
      {
        index: 0,
        header: "@@ -26,7 +26,11 @@ async fn handle_anthropic_messages(",
        oldStart: 26,
        oldLines: 7,
        newStart: 26,
        newLines: 11,
        rawPatch: "@@ -26,7 +26,11 @@\n ...",
        lines: [
          { kind: "context", oldLine: 26, newLine: 26, content: "    let candidates = state.router.ordered_candidates(&payload.model);" },
          { kind: "del", oldLine: 27, content: "    for provider in candidates.take(1) {" },
          { kind: "add", newLine: 27, content: "    for provider in candidates.into_iter().filter(|p| p.enabled) {" },
          { kind: "context", oldLine: 28, newLine: 28, content: "        match forward_with_translation(&provider, &payload).await {" },
          { kind: "add", newLine: 29, content: "            Ok(response) => {" },
          { kind: "add", newLine: 30, content: "                state.metrics.record_success(&provider.id, response.latency_ms, response.tokens);" },
          { kind: "add", newLine: 31, content: "                return (StatusCode::OK, response.into_axum_body()).into_response();" },
          { kind: "add", newLine: 32, content: "            }" },
        ],
      },
      {
        index: 1,
        header: "@@ -44,4 +48,7 @@ async fn handle_anthropic_messages(",
        oldStart: 44,
        oldLines: 4,
        newStart: 48,
        newLines: 7,
        rawPatch: "@@ -44,4 +48,7 @@\n ...",
        lines: [
          { kind: "context", oldLine: 44, newLine: 48, content: "            Err(err) if err.is_retryable_status() => {" },
          { kind: "del", oldLine: 45, content: "                return err.into_response();" },
          { kind: "add", newLine: 49, content: "                state.metrics.record_failover(&provider.id);" },
          { kind: "add", newLine: 50, content: "                tracing::warn!(provider = %provider.id, \"failover triggered\");" },
          { kind: "add", newLine: 51, content: "                continue;" },
          { kind: "context", oldLine: 46, newLine: 52, content: "            }" },
        ],
      },
    ],
  },
  "crates/core-http/src/router_scan.rs": {
    path: "crates/core-http/src/router_scan.rs",
    staged: false,
    isBinary: false,
    additions: 5,
    deletions: 1,
    hunks: [
      {
        index: 0,
        header: "@@ -61,5 +61,9 @@ pub fn scan_axum_routes(src: &str)",
        oldStart: 61,
        oldLines: 5,
        newStart: 61,
        newLines: 9,
        rawPatch: "@@ -61,5 +61,9 @@\n ...",
        lines: [
          { kind: "context", oldLine: 61, newLine: 61, content: "    let re = Regex::new(r#\"\\.route\\(\"([^\"]+)\",\\s*(get|post|put|delete|patch)\\((\\w+)\\)\"#)?;" },
          { kind: "del", oldLine: 62, content: "    // Only matches single-line route declarations" },
          { kind: "add", newLine: 62, content: "    // Matches chained axum::routing handlers & extracts line numbers" },
          { kind: "add", newLine: 63, content: "    for cap in re.captures_iter(src) {" },
          { kind: "add", newLine: 64, content: "        discovered.push(DiscoveredRoute::from_capture(file, &cap));" },
          { kind: "add", newLine: 65, content: "    }" },
        ],
      },
    ],
  },
};

export const MOCK_CONFLICT_FILE: ConflictFileDto = {
  path: "crates/core-ops/src/deploy.rs",
  baseText: `pub async fn run_deploy_recipe(host: &HostProfile, recipe: &DeployRecipe) -> Result<DeployReport, OpsError> {
    let session = connect_ssh(host).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let res = session.exec(&step.command, 60).await?;
        outputs.push(res);
    }
    Ok(DeployReport { host_id: host.id.clone(), outputs })
}`,
  oursText: `pub async fn run_deploy_recipe(host: &HostProfile, recipe: &DeployRecipe) -> Result<DeployReport, OpsError> {
    let session = connect_ssh_with_keepalive(host, 15).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let res = session.exec(&step.command, recipe.step_timeout_secs).await?;
        if res.exit_code != 0 {
            return Err(OpsError::StepFailed { step: step.name.clone(), stderr: res.stderr });
        }
        outputs.push(res);
    }
    Ok(DeployReport { host_id: host.id.clone(), outputs, rolled_back: false })
}`,
  theirsText: `pub async fn run_deploy_recipe(host: &HostProfile, recipe: &DeployRecipe) -> Result<DeployReport, OpsError> {
    let session = connect_ssh(host).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let started = std::time::Instant::now();
        let res = session.exec(&step.command, 120).await?;
        metrics::record_step_duration(&step.name, started.elapsed());
        outputs.push(res);
    }
    Ok(DeployReport { host_id: host.id.clone(), outputs, rolled_back: false })
}`,
  mergedText: `pub async fn run_deploy_recipe(host: &HostProfile, recipe: &DeployRecipe) -> Result<DeployReport, OpsError> {
    let session = connect_ssh_with_keepalive(host, 15).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let started = std::time::Instant::now();
        let res = session.exec(&step.command, recipe.step_timeout_secs).await?;
        metrics::record_step_duration(&step.name, started.elapsed());
        if res.exit_code != 0 {
            return Err(OpsError::StepFailed { step: step.name.clone(), stderr: res.stderr });
        }
        outputs.push(res);
    }
    Ok(DeployReport { host_id: host.id.clone(), outputs, rolled_back: false })
}`,
  hunks: [
    {
      index: 0,
      oursLabel: "HEAD (feat/workbench-v2)",
      theirsLabel: "origin/main",
      base: `    let session = connect_ssh(host).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let res = session.exec(&step.command, 60).await?;
        outputs.push(res);
    }`,
      ours: `    let session = connect_ssh_with_keepalive(host, 15).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let res = session.exec(&step.command, recipe.step_timeout_secs).await?;
        if res.exit_code != 0 {
            return Err(OpsError::StepFailed { step: step.name.clone(), stderr: res.stderr });
        }
        outputs.push(res);
    }`,
      theirs: `    let session = connect_ssh(host).await?;
    let mut outputs = Vec::new();
    for step in &recipe.steps {
        let started = std::time::Instant::now();
        let res = session.exec(&step.command, 120).await?;
        metrics::record_step_duration(&step.name, started.elapsed());
        outputs.push(res);
    }`,
    },
  ],
};

export const MOCK_REBASE_ITEMS: RebaseTodoItem[] = [
  { oid: "a8f4c12e", shortOid: "a8f4c12", action: "pick", subject: "feat(harness): add Anthropic <-> OpenAI SSE failover bridge" },
  { oid: "e32d189a", shortOid: "e32d189", action: "reword", subject: "wip: wire gateway metrics & token accounting", newMessage: "feat(harness): add latency & token metrics to local gateway" },
  { oid: "c19b4e0d", shortOid: "c19b4e0", action: "squash", subject: "fix(stream): flush final delta frame on EOF" },
  { oid: "b50129fa", shortOid: "b50129f", action: "fixup", subject: "chore: remove debug println" },
  { oid: "94de210c", shortOid: "94de210", action: "drop", subject: "temp: scratch bench test" },
];

export const MOCK_CHECKPOINTS: ShadowCheckpointDto[] = [
  {
    id: "chk-1766304120000",
    refName: "refs/riffwave/checkpoints/1766304120000",
    label: "AI 重构 Gateway SSE 转发前自动存档",
    branch: "feat/workbench-v2",
    createdAt: "2026-12-21 15:38:12",
    relativeTime: "18 分钟前",
    changedFiles: 4,
    summary: "+142 / -23 (gateway.rs, checkpoints.rs, router_scan.rs)",
    treeOid: "89c4f1e2",
  },
  {
    id: "chk-1766301010000",
    refName: "refs/riffwave/checkpoints/1766301010000",
    label: "发布前手动安全快照",
    branch: "feat/workbench-v2",
    createdAt: "2026-12-21 14:46:50",
    relativeTime: "1 小时前",
    changedFiles: 2,
    summary: "+64 / -8 (deploy.rs, metrics.rs)",
    treeOid: "41b8d9a3",
  },
  {
    id: "chk-1766295200000",
    refName: "refs/riffwave/checkpoints/1766295200000",
    label: "切换分支前工作区快照",
    branch: "main",
    createdAt: "2026-12-21 13:10:00",
    relativeTime: "3 小时前",
    changedFiles: 6,
    summary: "+310 / -41 (Cargo.toml, core-code/src/lib.rs)",
    treeOid: "2f09a7c1",
  },
];

export const MOCK_ENVIRONMENTS: EnvironmentProfile[] = [
  {
    name: "dev",
    variables: {
      BASE_URL: "http://127.0.0.1:17425",
      API_URL: "http://127.0.0.1:8080",
      API_TOKEN: "rw_dev_local_token",
    },
  },
  {
    name: "staging",
    variables: {
      BASE_URL: "https://staging-api.riffwave.top",
      API_URL: "https://staging-api.riffwave.top",
      API_TOKEN: "rw_stg_••••••",
    },
  },
  {
    name: "prod",
    variables: {
      BASE_URL: "https://api.riffwave.top",
      API_URL: "https://api.riffwave.top",
      API_TOKEN: "rw_prod_••••••",
    },
  },
];

export const MOCK_HTTP_REQUESTS: HttpRequestSpec[] = [
  {
    id: "req-orders-checkout",
    name: "创建订单并校验库存",
    collection: "orders.toml",
    filePath: ".riffwave/api/orders.toml",
    method: "POST",
    url: "{{API_URL}}/api/v1/orders/checkout",
    params: [{ key: "dry_run", value: "false", enabled: true }],
    headers: [
      { key: "Authorization", value: "Bearer {{API_TOKEN}}", enabled: true },
      { key: "Content-Type", value: "application/json", enabled: true },
    ],
    bodyType: "json",
    body: JSON.stringify(
      {
        sku_id: "rw-pro-annual",
        quantity: 2,
        coupon_code: "VIBE2026",
      },
      null,
      2
    ),
    timeoutMs: 10000,
    followRedirects: true,
  },
  {
    id: "req-gateway-health",
    name: "AI 本地网关健康检查",
    collection: "gateway.toml",
    filePath: ".riffwave/api/gateway.toml",
    method: "GET",
    url: "{{BASE_URL}}/health",
    params: [],
    headers: [{ key: "Accept", value: "application/json", enabled: true }],
    bodyType: "none",
    body: "",
    timeoutMs: 5000,
    followRedirects: true,
  },
  {
    id: "req-gateway-models",
    name: "拉取已路由模型清单",
    collection: "gateway.toml",
    filePath: ".riffwave/api/gateway.toml",
    method: "GET",
    url: "{{BASE_URL}}/v1/models",
    params: [],
    headers: [{ key: "Authorization", value: "Bearer {{API_TOKEN}}", enabled: true }],
    bodyType: "none",
    body: "",
    timeoutMs: 8000,
    followRedirects: true,
  },
];

export const MOCK_DISCOVERED_ROUTES: DiscoveredRoute[] = [
  { method: "POST", path: "/v1/messages", framework: "Axum (Rust)", sourceFile: "crates/core-harness/src/gateway.rs", lineNumber: 15, handlerName: "handle_anthropic_messages" },
  { method: "POST", path: "/v1/chat/completions", framework: "Axum (Rust)", sourceFile: "crates/core-harness/src/gateway.rs", lineNumber: 16, handlerName: "handle_openai_chat" },
  { method: "GET", path: "/v1/models", framework: "Axum (Rust)", sourceFile: "crates/core-harness/src/gateway.rs", lineNumber: 17, handlerName: "handle_list_models" },
  { method: "GET", path: "/health", framework: "Axum (Rust)", sourceFile: "crates/core-harness/src/gateway.rs", lineNumber: 18, handlerName: "handle_health" },
  { method: "POST", path: "/api/v1/orders/checkout", framework: "FastAPI (Python)", sourceFile: "services/billing/routes.py", lineNumber: 42, handlerName: "checkout_order" },
];

export const MOCK_HTTP_HISTORY: HttpHistoryItem[] = [
  { id: "h-1", timestamp: "15:40:12", method: "POST", url: "http://127.0.0.1:8080/api/v1/orders/checkout", status: 500, durationMs: 184 },
  { id: "h-2", timestamp: "15:37:44", method: "GET", url: "http://127.0.0.1:17425/health", status: 200, durationMs: 4 },
  { id: "h-3", timestamp: "15:31:09", method: "GET", url: "http://127.0.0.1:17425/v1/models", status: 200, durationMs: 9 },
];

export const MOCK_HOSTS: HostProfileDto[] = [
  {
    id: "host-sg-prod",
    name: "新加坡生产主节点",
    host: "103.214.88.42",
    port: 22,
    username: "deploy",
    authKind: "key",
    keyPath: "~/.ssh/id_ed25519_riffwave",
    regionTag: "ap-southeast-1",
    status: "online",
  },
  {
    id: "host-sh-stg",
    name: "上海预发测试服务器",
    host: "118.25.192.14",
    port: 2222,
    username: "ops",
    authKind: "key",
    keyPath: "~/.ssh/id_ed25519_staging",
    regionTag: "cn-shanghai",
    status: "degraded",
  },
  {
    id: "host-gpu-worker",
    name: "推理调度边缘服务器",
    host: "45.77.120.89",
    port: 22,
    username: "root",
    authKind: "password",
    regionTag: "jp-tokyo",
    status: "online",
  },
];

export const MOCK_HOST_METRICS: Record<string, HostMetricsDto> = {
  "host-sg-prod": {
    hostId: "host-sg-prod",
    collectedAt: "15:43:20",
    cpuUsagePercent: 34.8,
    cpuHistory: [26, 29, 31, 38, 42, 35, 33, 36, 34, 35],
    memUsedMb: 5420,
    memTotalMb: 16384,
    diskUsedGb: 48.2,
    diskTotalGb: 160,
    diskMount: "/",
    loadAvg: [0.84, 0.92, 0.78],
    uptimeHuman: "42 天 11 小时 18 分",
    containers: [
      { id: "c81a9f2d", name: "riffwave-api", image: "ghcr.io/riffwave/api:v2.4.1", status: "Up 12 days (healthy)", state: "running", ports: "0.0.0.0:8080->8080/tcp", cpuPercent: "12.4%", memUsage: "642 MiB" },
      { id: "a902ef11", name: "riffwave-gateway", image: "ghcr.io/riffwave/gateway:v2.4.1", status: "Up 12 days (healthy)", state: "running", ports: "127.0.0.1:17425->17425/tcp", cpuPercent: "8.1%", memUsage: "318 MiB" },
      { id: "e30b77c4", name: "postgres-primary", image: "postgres:16-alpine", status: "Up 42 days (healthy)", state: "running", ports: "127.0.0.1:5432->5432/tcp", cpuPercent: "6.5%", memUsage: "2.1 GiB" },
      { id: "f120d890", name: "billing-worker", image: "ghcr.io/riffwave/worker:v2.4.0", status: "Restarting (1) 18 seconds ago", state: "restarting", ports: "-", cpuPercent: "4.2%", memUsage: "190 MiB" },
    ],
  },
  "host-sh-stg": {
    hostId: "host-sh-stg",
    collectedAt: "15:43:18",
    cpuUsagePercent: 78.2,
    cpuHistory: [44, 52, 61, 69, 75, 81, 79, 76, 80, 78],
    memUsedMb: 6780,
    memTotalMb: 8192,
    diskUsedGb: 61.5,
    diskTotalGb: 80,
    diskMount: "/",
    loadAvg: [3.14, 2.86, 2.41],
    uptimeHuman: "9 天 4 小时 02 分",
    containers: [
      { id: "b9120a4f", name: "riffwave-api-stg", image: "ghcr.io/riffwave/api:canary", status: "Up 2 hours", state: "running", ports: "0.0.0.0:8080->8080/tcp", cpuPercent: "49.1%", memUsage: "1.9 GiB" },
      { id: "d142c8e1", name: "redis-cache", image: "redis:7-alpine", status: "Up 9 days", state: "running", ports: "6379/tcp", cpuPercent: "1.8%", memUsage: "212 MiB" },
    ],
  },
  "host-gpu-worker": {
    hostId: "host-gpu-worker",
    collectedAt: "15:43:19",
    cpuUsagePercent: 21.4,
    cpuHistory: [18, 22, 19, 25, 24, 20, 21, 22, 20, 21],
    memUsedMb: 9210,
    memTotalMb: 32768,
    diskUsedGb: 112.4,
    diskTotalGb: 500,
    diskMount: "/",
    loadAvg: [0.42, 0.51, 0.49],
    uptimeHuman: "19 天 22 小时 55 分",
    containers: [
      { id: "77aa120c", name: "edge-router", image: "ghcr.io/riffwave/edge:v1.9", status: "Up 19 days", state: "running", ports: "0.0.0.0:443->443/tcp", cpuPercent: "5.2%", memUsage: "410 MiB" },
    ],
  },
};

export const MOCK_LOG_STREAM: LogStreamLine[] = [
  { id: "log-1", timestamp: "15:42:51.102", level: "info", service: "riffwave-api", text: "Listening on 0.0.0.0:8080 (workers=8, rustls=enabled)" },
  { id: "log-2", timestamp: "15:42:54.319", level: "info", service: "riffwave-gateway", text: "POST /v1/messages 200 OK provider=anthropic-primary latency=584ms" },
  { id: "log-3", timestamp: "15:43:02.044", level: "warn", service: "billing-worker", text: "pool connection wait exceeded 1500ms (active=20/20, idle=0)" },
  { id: "log-4", timestamp: "15:43:04.881", level: "error", service: "billing-worker", text: "ERROR sqlx::pool::PoolTimedOut: timed out while waiting for an open connection on postgres://127.0.0.1:5432/riffwave_prod" },
  { id: "log-5", timestamp: "15:43:04.889", level: "error", service: "billing-worker", text: "PANIC at services/billing/src/checkout.rs:118:22: called `Result::unwrap()` on an `Err` value: PoolTimedOut" },
  { id: "log-6", timestamp: "15:43:05.120", level: "error", service: "billing-worker", text: "Container billing-worker exited with code 101 — scheduling restart #4" },
  { id: "log-7", timestamp: "15:43:09.405", level: "info", service: "riffwave-api", text: "GET /health 200 OK latency=2ms" },
];

export const MOCK_REMOTE_SFTP: SftpEntry[] = [
  { name: "releases", path: "/srv/riffwave/releases", isDir: true, size: 4096, permissions: "drwxr-xr-x", modifiedAt: "2026-12-21 14:10" },
  { name: "shared", path: "/srv/riffwave/shared", isDir: true, size: 4096, permissions: "drwxr-xr-x", modifiedAt: "2026-12-20 09:30" },
  { name: "docker-compose.prod.yml", path: "/srv/riffwave/docker-compose.prod.yml", isDir: false, size: 3284, permissions: "-rw-r--r--", modifiedAt: "2026-12-21 12:04" },
  { name: "Caddyfile", path: "/srv/riffwave/Caddyfile", isDir: false, size: 1120, permissions: "-rw-r--r--", modifiedAt: "2026-12-19 18:22" },
  { name: ".env.production", path: "/srv/riffwave/.env.production", isDir: false, size: 842, permissions: "-rw-------", modifiedAt: "2026-12-18 11:05" },
];

export const MOCK_DEPLOY_RECIPES: DeployRecipeDto[] = [
  {
    id: "recipe-prod-rolling",
    name: "生产零停机滚动发布",
    description: "自动构建 Release 产物、上传镜像清单并热重启 riffwave-api 与 billing-worker",
    hostId: "host-sg-prod",
    targetDir: "/srv/riffwave",
    createCheckpointBeforeDeploy: true,
    steps: [
      { name: "拉取最新生产镜像", command: "docker compose -f /srv/riffwave/docker-compose.prod.yml pull" },
      { name: "执行数据库增量迁移", command: "docker compose -f /srv/riffwave/docker-compose.prod.yml run --rm riffwave-api migrate" },
      { name: "滚动更新 API 与 Worker", command: "docker compose -f /srv/riffwave/docker-compose.prod.yml up -d --remove-orphans" },
      { name: "健康探针校验", command: "curl -fsS http://127.0.0.1:8080/health" },
    ],
  },
  {
    id: "recipe-stg-quick",
    name: "预发环境快速热部署",
    description: "同步配置并重启上海预发服务器容器",
    hostId: "host-sh-stg",
    targetDir: "/srv/riffwave-stg",
    createCheckpointBeforeDeploy: true,
    steps: [
      { name: "重启预发 API 容器", command: "docker restart riffwave-api-stg" },
      { name: "检查启动日志", command: "docker logs --tail 30 riffwave-api-stg" },
    ],
  },
];
