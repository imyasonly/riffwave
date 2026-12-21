export type WorkspaceId = "ai" | "code" | "git" | "api" | "ops";
export type WorkbenchMode = "vibe" | "pro";
export type ThemeMode = "dark" | "light";

/* ======================== core-bridge ======================== */

export type DiagnosticSource = "git_conflict" | "http_failure" | "ops_log_error" | "code_snippet";
export type DiagnosticSeverity = "info" | "warning" | "error" | "critical";

export interface DiagnosticContext {
  id: string;
  source: DiagnosticSource;
  severity: DiagnosticSeverity;
  title: string;
  summary: string;
  createdAt: string;
  filePath?: string;
  metadata: Record<string, string>;
  rawExcerpt: string;
  suggestedPromptZh: string;
  suggestedPromptEn?: string;
}

/* ======================== core-harness ======================== */

export type ProviderProtocol =
  | "openai_chat"
  | "openai_responses"
  | "anthropic_messages"
  | "gemini_generate";

export interface ProviderConfigDto {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  hasApiKey: boolean;
  defaultModel: string;
  modelAliases: Record<string, string>;
  priority: number;
  enabled: boolean;
  avgLatencyMs: number;
  totalTokens: number;
  failoverGroup?: string;
}

export interface UpsertProviderInput {
  id?: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  defaultModel: string;
  priority: number;
  enabled: boolean;
}

export interface DetectedCliDto {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  path?: string;
  version?: string;
  protocolTarget: "anthropic" | "openai" | "custom";
}

export interface GatewayStatusDto {
  running: boolean;
  host: string;
  port: number;
  endpointUrl: string;
  activeProviderId?: string;
  requestsServed: number;
  failoverEvents: number;
  avgLatencyMs: number;
  totalTokens: number;
}

export interface ChatMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  timestamp: string;
  providerName?: string;
  model?: string;
  cliTarget?: string;
  latencyMs?: number;
  tokensUsed?: number;
  streaming?: boolean;
  diagnosticId?: string;
}

export interface SessionChangedFile {
  path: string;
  status: "modified" | "added" | "deleted";
  additions: number;
  deletions: number;
  previewPatch: string;
}

/* ======================== core-code ======================== */

export interface FileTreeNode {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  language?: string;
  ignored?: boolean;
  children?: FileTreeNode[];
}

export interface FullFileText {
  path: string;
  content: string;
  fileSize: number;
  totalLines: number;
  language: string;
}

export interface TransferSummary {
  localPath: string;
  remotePath: string;
  bytesTransferred: number;
  durationMs: number;
}

export interface WindowedFileContent {
  path: string;
  totalLines: number;
  startLine: number;
  limit: number;
  fileSize: number;
  isBinary: boolean;
  language: string;
  lines: string[];
}

export interface SearchMatchItem {
  path: string;
  lineNumber: number;
  lineText: string;
  matchRanges: Array<[number, number]>;
}

export interface DiffSpan {
  text: string;
  emphasized: boolean;
}

export interface WordDiffLine {
  kind: "context" | "added" | "removed";
  oldLine?: number;
  newLine?: number;
  spans: DiffSpan[];
}

export interface WordDiffHunk {
  header: string;
  oldStart: number;
  newStart: number;
  lines: WordDiffLine[];
}

export interface WordDiffResult {
  additions: number;
  deletions: number;
  hunks: WordDiffHunk[];
}

/* ======================== core-git ======================== */

export interface FileStatusEntry {
  path: string;
  stagedStatus: string | null;
  unstagedStatus: string | null;
  isUntracked: boolean;
  isConflicted: boolean;
  changelist?: string;
}

export interface GitBranchInfo {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  tipOid: string;
}

export interface GitRepoStatus {
  repoRoot: string;
  branch: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  files: FileStatusEntry[];
  branches: GitBranchInfo[];
  stashes: GitStashEntry[];
  conflictCount: number;
}

export interface GitStashEntry {
  index: number;
  message: string;
  branch: string;
  timestamp: string;
}

export interface GraphEdge {
  fromLane: number;
  toLane: number;
  parentOid: string;
  colorIndex: number;
}

export interface GraphCommitNode {
  oid: string;
  shortOid: string;
  parents: string[];
  refs: Array<{ name: string; kind: "head" | "local" | "remote" | "tag" }>;
  author: string;
  email: string;
  timestamp: string;
  relativeTime: string;
  subject: string;
  body: string;
  lane: number;
  colorIndex: number;
  parentEdges: GraphEdge[];
  changedFiles?: Array<{ path: string; status: string; additions: number; deletions: number }>;
}

export interface GitDiffLine {
  kind: "context" | "add" | "del";
  oldLine?: number;
  newLine?: number;
  content: string;
}

export interface GitDiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: GitDiffLine[];
  rawPatch: string;
}

export interface GitFileDiff {
  path: string;
  staged: boolean;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: GitDiffHunk[];
}

export interface ConflictHunk {
  index: number;
  oursLabel: string;
  theirsLabel: string;
  base: string;
  ours: string;
  theirs: string;
}

export interface ConflictFileDto {
  path: string;
  baseText: string;
  oursText: string;
  theirsText: string;
  mergedText: string;
  hunks: ConflictHunk[];
}

export type RebaseAction = "pick" | "reword" | "squash" | "fixup" | "drop";

export interface RebaseTodoItem {
  oid: string;
  shortOid: string;
  action: RebaseAction;
  subject: string;
  newMessage?: string;
}

export interface ShadowCheckpointDto {
  id: string;
  refName: string;
  label: string;
  branch: string;
  createdAt: string;
  relativeTime: string;
  changedFiles: number;
  summary: string;
  treeOid: string;
}

/* ======================== core-http ======================== */

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS";

export interface KeyValuePair {
  key: string;
  value: string;
  enabled: boolean;
}

export interface HttpRequestSpec {
  id: string;
  name: string;
  collection: string;
  filePath?: string;
  method: HttpMethod;
  url: string;
  params: KeyValuePair[];
  headers: KeyValuePair[];
  bodyType: "none" | "json" | "raw" | "form";
  body: string;
  timeoutMs: number;
  followRedirects: boolean;
}

export interface EnvironmentProfile {
  name: string;
  variables: Record<string, string>;
}

export interface HttpResponseSnapshot {
  status: number;
  statusText: string;
  durationMs: number;
  sizeBytes: number;
  contentType: string;
  headers: Array<{ key: string; value: string }>;
  bodyRaw: string;
  bodyPretty: string;
  errorMessage?: string;
  diagnostic?: DiagnosticContext;
}

export interface DiscoveredRoute {
  method: HttpMethod;
  path: string;
  framework: string;
  sourceFile: string;
  lineNumber: number;
  handlerName: string;
}

export interface HttpHistoryItem {
  id: string;
  timestamp: string;
  method: HttpMethod;
  url: string;
  status: number;
  durationMs: number;
}

/* ======================== core-ops ======================== */

export interface HostProfileDto {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authKind: "key" | "password";
  keyPath?: string;
  password?: string;
  regionTag?: string;
  status: "online" | "degraded" | "offline";
}

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  status: string;
  state: "running" | "restarting" | "exited";
  ports: string;
  cpuPercent?: string;
  memUsage?: string;
}

export interface HostMetricsDto {
  hostId: string;
  collectedAt: string;
  cpuUsagePercent: number;
  cpuHistory: number[];
  memUsedMb: number;
  memTotalMb: number;
  diskUsedGb: number;
  diskTotalGb: number;
  diskMount: string;
  loadAvg: [number, number, number];
  uptimeHuman: string;
  containers: ContainerSummary[];
}

export interface SshExecResult {
  command: string;
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timestamp: string;
}

export interface LogStreamLine {
  id: string;
  timestamp: string;
  level: "info" | "warn" | "error";
  service: string;
  text: string;
}

export interface SftpEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  permissions: string;
  modifiedAt: string;
}

export interface DeployRecipeStep {
  name: string;
  command: string;
  status?: "pending" | "running" | "success" | "failed";
  output?: string;
}

export interface DeployRecipeDto {
  id: string;
  name: string;
  description: string;
  hostId: string;
  targetDir: string;
  createCheckpointBeforeDeploy: boolean;
  steps: DeployRecipeStep[];
}
