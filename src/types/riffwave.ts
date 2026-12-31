export type WorkspaceId = "ai" | "code" | "git" | "api" | "ops" | "db";
export type ThemeMode = "dark" | "light";
export type ThemePresetId = "obsidian" | "paper" | "porcelain" | "terminal";

export interface ThemePresetMeta {
  id: ThemePresetId;
  name: string;
  subtitle: string;
  mode: ThemeMode;
  swatches: [string, string, string];
}

export const THEME_PRESETS: ThemePresetMeta[] = [
  {
    id: "paper",
    name: "暖纸编辑",
    subtitle: "Claude × Cursor · 温润纸感",
    mode: "light",
    swatches: ["#f5f4ee", "#faf9f5", "#c85a32"],
  },
  {
    id: "obsidian",
    name: "玄曜石墨",
    subtitle: "Linear × Zed · 深灰克制",
    mode: "dark",
    swatches: ["#0b0c0e", "#17191e", "#e56b24"],
  },
  {
    id: "porcelain",
    name: "精密白瓷",
    subtitle: "Vercel Geist · 极净黑白",
    mode: "light",
    swatches: ["#ffffff", "#fafafa", "#171717"],
  },
  {
    id: "terminal",
    name: "战术终端",
    subtitle: "Warp × Resend · 锌黑绿灯",
    mode: "dark",
    swatches: ["#09090b", "#16161b", "#22c55e"],
  },
];

export interface RecentWorkspace {
  path: string;
  name: string;
  lastOpenedAt: string;
  pinned?: boolean;
  branch?: string;
}

export type OpenProjectBehavior = "ask" | "current_window" | "new_window";

export interface IncomingOpenTarget {
  kind: "file" | "dir";
  path: string;
  parentDir: string;
  fileName: string;
}

export interface ShellOpenWithStatus {
  supported: boolean;
  platform: string;
  registered: boolean;
  matchesCurrentExe: boolean;
  registeredExePath?: string | null;
  currentExePath: string;
  extensionCount: number;
}

export interface ApplyAppIconResult {
  iconId: string;
  windowsUpdated: number;
  trayUpdated: boolean;
  shortcutsUpdated: number;
  icoPath?: string | null;
}

/* ======================== core-bridge ======================== */

export type DiagnosticSource = "git_conflict" | "http_failure" | "ops_log_error" | "code_snippet" | "db_query_error";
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
  keyCount: number;
  extraApiKeysMasked: string[];
  defaultModel: string;
  models: string[];
  modelAliases: Record<string, string>;
  priority: number;
  enabled: boolean;
  timeoutSecs: number;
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
  extraApiKeys?: string[];
  defaultModel: string;
  models?: string[];
  priority: number;
  enabled: boolean;
  timeoutSecs?: number;
  replaceEmptyKey?: boolean;
}

export interface GatewaySettingsDto {
  host: string;
  port: number;
  localApiKeyMasked: string;
  localApiKeyPreview?: string;
  requireLocalAuth: boolean;
  activeProviderId?: string | null;
  activeFailoverGroupId?: string | null;
}

export interface ModelAliasDto {
  alias: string;
  providerId?: string | null;
  failoverGroupId?: string | null;
  targetModel: string;
}

export interface FailoverTargetDto {
  providerId: string;
  modelOverride?: string | null;
  priority: number;
}

export interface FailoverGroupDto {
  id: string;
  name: string;
  targets: FailoverTargetDto[];
  retryOnStatus: number[];
}

export interface UsageRecordDto {
  id: string;
  timestamp: string;
  providerId: string;
  providerLabel: string;
  requestedModel: string;
  upstreamModel: string;
  clientProtocol: string;
  upstreamProtocol: string;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  latencyMs: number;
  statusCode?: number | null;
  succeeded: boolean;
  failoverAttempt: number;
  errorMessage?: string | null;
}

export interface ImportProviderItemDto {
  refId: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKeyMasked: string;
  defaultModel: string;
  models: string[];
  alreadyExists: boolean;
  existingName?: string | null;
}

export interface ImportSourceDto {
  id: string;
  name: string;
  path: string;
  found: boolean;
  items: ImportProviderItemDto[];
}

export type KeyHealthState = "healthy" | "cooling" | "auth_failed" | "quota_exhausted";

export interface KeyHealthDto {
  slotIndex: number;
  keyMasked: string;
  state: KeyHealthState;
  cooldownRemainingSecs: number;
  consecutiveFailures: number;
  lastErrorKind?: string | null;
  lastErrorSummary?: string | null;
  lastStatusCode?: number | null;
  updatedAt?: string | null;
}

export interface ProviderHealthDto {
  providerId: string;
  state: KeyHealthState;
  cooldownRemainingSecs: number;
  healthyKeys: number;
  totalKeys: number;
  lastErrorSummary?: string | null;
  keys: KeyHealthDto[];
}

export interface RouteHealthSnapshotDto {
  enableSmartCooldown: boolean;
  enableSecretRedaction: boolean;
  redactionsTotal: number;
  providers: ProviderHealthDto[];
}

export interface RedactionMatchDto {
  kind: string;
  placeholder: string;
  length: number;
  preview: string;
}

export interface RedactionPreviewDto {
  redactedText: string;
  restoredText: string;
  matches: RedactionMatchDto[];
}

export interface ProviderTestResultDto {
  ok: boolean;
  providerId: string;
  model: string;
  latencyMs: number;
  message: string;
}

export interface WorktreeInfoDto {
  id: string;
  branchName: string;
  worktreePath: string;
  repoRoot: string;
  baseRef: string;
}

export type PermissionMode =
  | "read_only"
  | "workspace_write"
  | "auto_edit"
  | "danger_full_access";

export interface ToolDiffPreviewDto {
  filePath: string;
  additions: number;
  deletions: number;
  hunksText: string;
}

export interface ToolCallRecord {
  id: string;
  name: string;
  category: string;
  summary: string;
  argsJson: string;
  outputPreview: string;
  isError: boolean;
  durationMs: number;
  diffPreview?: ToolDiffPreviewDto | null;
  spilledPath?: string | null;
}

export interface AgentTodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled" | string;
}

export interface PendingApprovalDto {
  requestId: string;
  toolName: string;
  category: string;
  summary: string;
  argsPreview: string;
  riskLevel: string;
}

export interface PendingQuestionDto {
  questionId: string;
  question: string;
  options: string[];
  allowFreeform: boolean;
}

export interface BackgroundJobDto {
  id: string;
  sessionId: string;
  command: string;
  cwd: string;
  status: string;
  exitCode?: number | null;
  startedAt: string;
  outputPreview: string;
}

export interface SessionSummaryDto {
  sessionId: string;
  title: string;
  workspacePath: string;
  engineId: string;
  createdAt: string;
  updatedAt: string;
  eventCount: number;
  externalSessionId?: string | null;
  latestCheckpointRef?: string | null;
  todos: AgentTodoItem[];
}

export type McpTransportConfig =
  | {
      kind: "stdio";
      command: string;
      args: string[];
      env?: Record<string, string>;
      cwd?: string | null;
    }
  | {
      kind: "streamable_http";
      url: string;
      headers?: Record<string, string>;
    };

export interface McpServerConfigDto {
  id: string;
  name: string;
  enabled: boolean;
  transport: McpTransportConfig;
  timeoutMs: number;
  instructions?: string | null;
  source?: string | null;
}

export interface McpToolInfoDto {
  serverId: string;
  serverName: string;
  toolName: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface McpServerStatusDto {
  config: McpServerConfigDto;
  state: "connected" | "disconnected" | "error" | string;
  tools: McpToolInfoDto[];
  serverInstructions?: string | null;
  lastLatencyMs?: number | null;
  lastError?: string | null;
}

export interface SkillSummaryDto {
  name: string;
  description: string;
  source: string;
  path: string;
  enabled: boolean;
}

export type PluginExecutionKindDto =
  | {
      kind: "command";
      executable: string;
      args: string[];
      cwd?: string | null;
      env?: Record<string, string>;
    }
  | {
      kind: "webhook";
      url: string;
      method: string;
      headers?: Record<string, string>;
    };

export interface CustomToolPluginDto {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  execution: PluginExecutionKindDto;
  inputSchema: Record<string, unknown>;
  requiresApproval: boolean;
  timeoutMs: number;
  source?: string | null;
}

export interface CustomCliInputDto {
  id?: string;
  displayName: string;
  executable: string;
  defaultArgs?: string[];
  versionArgs?: string[];
  transport?: "cli" | "acp";
  protocolTarget?: string;
  installHint?: string;
}

export interface AcpOptionItemDto {
  value: string;
  name: string;
  description?: string;
}

export interface AcpOptionListDto {
  configId: string;
  current: string;
  options: AcpOptionItemDto[];
}

export interface AcpAgentOptionsDto {
  models?: AcpOptionListDto;
  modes?: AcpOptionListDto;
  effortsByModel?: Record<string, AcpOptionListDto | null | undefined>;
  currentEffort?: AcpOptionListDto;
}

export interface AcpAgentStatusDto {
  id: string;
  name: string;
  command: string;
  args: string[];
  viaNpx: boolean;
  installed: boolean;
  resolvedPath?: string | null;
  installHint: string;
  custom: boolean;
  cachedOptions?: AcpAgentOptionsDto;
}

export interface LaunchScriptItem {
  id: string;
  name: string;
  command: string;
  cwd?: string;
  profileId?: string;
}

export interface RunningScriptState {
  scriptId: string;
  sessionId: string;
  groupId: string;
  status: "running" | "exited";
  exitCode: number | null;
}

export interface SuggestedLaunchScriptDto {
  name: string;
  command: string;
  cwd?: string | null;
  description: string;
}

export interface LaunchScriptSuggestionResultDto {
  scripts: SuggestedLaunchScriptDto[];
  source: "ai" | "manifest" | string;
  model?: string | null;
  note?: string | null;
}

export interface DetectedCliDto {
  id: string;
  name: string;
  command: string;
  installed: boolean;
  path?: string;
  version?: string;
  installHint?: string;
  protocolTarget: string;
}

export interface GatewayStatusDto {
  running: boolean;
  host: string;
  port: number;
  endpointUrl: string;
  localApiKeyMasked?: string;
  requireLocalAuth?: boolean;
  activeProviderId?: string | null;
  activeFailoverGroupId?: string | null;
  requestsServed: number;
  failoverEvents: number;
  avgLatencyMs: number;
  totalTokens: number;
  enableSmartCooldown?: boolean;
  enableSecretRedaction?: boolean;
  redactionsTotal?: number;
}

export interface AttachedContextChip {
  id: string;
  kind: "file" | "diagnostic" | "snippet";
  label: string;
  path?: string;
  content?: string;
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
  error?: boolean;
  diagnosticId?: string;
  attachments?: AttachedContextChip[];
  thinking?: string;
  thinkingDurationMs?: number;
  toolCalls?: ToolCallRecord[];
  checkpointRef?: string;
  stepsUsed?: number;
}

export interface AiChatTurnInput {
  role: "user" | "assistant" | "system";
  content: string;
}

export interface AiSessionThread {
  id: string;
  forkedFrom?: { threadId: string; messageId: string };
  title: string;
  workspacePath: string | null;
  createdAt: string;
  updatedAt: string;
  pinned?: boolean;
  providerId?: string;
  model?: string;
  cliId: string;
  engineId?: string;
  permissionMode?: PermissionMode;
  planMode?: boolean;
  routeViaGateway?: boolean;
  autoCheckpoint?: boolean;
  externalSessionId?: string;
  acpModel?: string;
  acpEffort?: string;
  acpMode?: string;
  todos?: AgentTodoItem[];
  useWorktree: boolean;
  systemPrompt?: string;
  temperature: number;
  maxTokens: number;
  messages: ChatMessage[];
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
  hasChildren?: boolean;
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

export interface FsMutationResult {
  path: string;
  isDir: boolean;
}

export interface FsRenameResult {
  oldPath: string;
  newPath: string;
  isDir: boolean;
}

export interface SearchRequestOptions {
  query: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  wholeWord?: boolean;
  includeGlobs?: string[];
  excludeGlobs?: string[];
  scopePath?: string | null;
  respectGitignore?: boolean;
  includeHidden?: boolean;
  maxResults?: number | null;
}

export interface SearchWorkspaceResult {
  query: string;
  matches: SearchMatchItem[];
  totalMatches: number;
  filesSearched: number;
  filesWithMatches: number;
  truncated: boolean;
  elapsedMs: number;
}

export interface ReplaceSkippedFile {
  path: string;
  reason: string;
}

export interface ReplaceInWorkspaceResult {
  filesChanged: number;
  replacements: number;
  changedPaths: string[];
  skippedFiles: ReplaceSkippedFile[];
  dryRun: boolean;
  elapsedMs: number;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
  size: number;
  language: string;
}

export type SymbolKind =
  | "function"
  | "method"
  | "struct"
  | "class"
  | "enum"
  | "interface"
  | "trait"
  | "type"
  | "module"
  | "constant"
  | "variable"
  | "section"
  | "selector"
  | "element"
  | "table"
  | "view"
  | "index"
  | "trigger";

export interface SymbolItem {
  name: string;
  kind: SymbolKind;
  line: number;
  col: number;
  detail: string | null;
}

export interface SymbolLocation {
  path: string;
  line: number;
  col: number;
  lineText: string;
  kind: SymbolKind | null;
  isCurrentFile: boolean;
}

export interface FormatDocumentResult {
  formatted: string;
  formatter: string;
  changed: boolean;
}

export type FormatterMode = "auto" | "builtin" | "external";

export interface FormatDocumentOptions {
  tabSize?: number;
  insertSpaces?: boolean;
  mode?: FormatterMode;
  customCommand?: string;
}

export interface FormatterProbeEntry {
  id: string;
  label: string;
  languages: string[];
  installed: boolean;
  path?: string | null;
  hasBuiltinFallback: boolean;
}

export type BottomPanelTab = "terminal" | "git-console" | "output";

export interface TerminalProfile {
  id: string;
  label: string;
  program: string;
  args: string[];
  icon: string;
  isDefault: boolean;
  available: boolean;
}

export interface TerminalSession {
  id: string;
  profileId: string;
  title: string;
  cwd: string;
  shellName: string;
}

export interface GitCommandLogEntry {
  id: string;
  timestamp: string;
  cwd: string;
  command: string;
  args: string[];
  exitCode: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  category: string;
  isReadonly: boolean;
}

export interface DocumentDiagnostic {
  line: number;
  col: number;
  severity: "error" | "warning" | string;
  message: string;
}

export interface SqlStatementSummary {
  total: number;
  ddl: number;
  select: number;
  insert: number;
  update: number;
  delete: number;
  other: number;
}

export interface SqlForeignKeyRef {
  table: string;
  column: string;
}

export interface SqlColumnSchema {
  name: string;
  dataType: string;
  primaryKey: boolean;
  notNull: boolean;
  unique: boolean;
  defaultValue?: string | null;
  references?: SqlForeignKeyRef | null;
}

export interface SqlTableSchema {
  name: string;
  line: number;
  columns: SqlColumnSchema[];
}

export interface SqlObjectRef {
  name: string;
  line: number;
  detail?: string | null;
}

export type InspectionPayload =
  | {
      kind: "sql";
      statements: SqlStatementSummary;
      tables: SqlTableSchema[];
      views: SqlObjectRef[];
      indexes: SqlObjectRef[];
      routines: SqlObjectRef[];
      triggers: SqlObjectRef[];
      ctes: SqlObjectRef[];
    }
  | {
      kind: "tree";
      rootType: string;
      nodeCount: number;
      maxDepth: number;
      value: unknown;
    }
  | {
      kind: "table";
      delimiter: string;
      headers: string[];
      columnTypes: string[];
      totalRows: number;
      rows: string[][];
      truncated: boolean;
    }
  | {
      kind: "markup";
      rootTag: string | null;
      elementCount: number;
      selfClosingCount: number;
    }
  | { kind: "none" };

export interface DocumentInspection {
  language: string;
  valid: boolean;
  summary: string;
  diagnostics: DocumentDiagnostic[];
  payload: InspectionPayload;
}

export interface HexWindowDto {
  path: string;
  fileSize: number;
  offset: number;
  length: number;
  bytes: number[];
}

export interface ArchiveEntryDto {
  name: string;
  compressedSize: number;
  uncompressedSize: number;
  isDir: boolean;
}

export interface XlsxSheetDto {
  name: string;
  headers: string[];
  rows: string[][];
  totalRows: number;
  truncated: boolean;
}

export interface DocxBlockDto {
  blockType: "heading" | "paragraph" | "table" | string;
  level?: number | null;
  text?: string | null;
  rows?: string[][] | null;
}

export type BinaryInspectionDto =
  | {
      kind: "image";
      mime: string;
      base64: string;
      fileSize: number;
      width?: number | null;
      height?: number | null;
    }
  | {
      kind: "pdf";
      base64: string;
      fileSize: number;
    }
  | {
      kind: "xlsx";
      fileSize: number;
      sheets: XlsxSheetDto[];
    }
  | {
      kind: "docx";
      fileSize: number;
      blocks: DocxBlockDto[];
    }
  | {
      kind: "archive";
      fileSize: number;
      totalEntries: number;
      totalUncompressed: number;
      entries: ArchiveEntryDto[];
    }
  | {
      kind: "binary";
      fileSize: number;
      magicLabel: string;
    };

export interface DiffSpan {
  text: string;
  emphasized: boolean;
}

export interface WordDiffLine {
  kind: "context" | "added" | "removed";
  oldLine?: number | null;
  newLine?: number | null;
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

export type GitOperationState =
  | "clean"
  | "merging"
  | "rebasing"
  | "cherry_picking"
  | "reverting"
  | "bisecting";

export interface FileStatusEntry {
  path: string;
  stagedStatus: string | null;
  unstagedStatus: string | null;
  isUntracked: boolean;
  isConflicted: boolean;
  changelist?: string;
  changelistId?: string;
}

export interface GitBranchInfo {
  name: string;
  isCurrent: boolean;
  isRemote: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  tipOid: string;
  lastCommitSubject?: string;
}

export interface GitTagInfo {
  name: string;
  shortOid: string;
  targetOid: string;
  isAnnotated: boolean;
  message?: string | null;
  timestamp: string;
}

export interface GitRemoteInfo {
  name: string;
  fetchUrl?: string | null;
  pushUrl?: string | null;
}

export interface GitChangelist {
  id: string;
  title: string;
  files: string[];
  isDefault: boolean;
}

export interface GitRepoStatus {
  repoRoot: string;
  branch: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  operationState?: GitOperationState;
  headMessage?: string | null;
  files: FileStatusEntry[];
  branches: GitBranchInfo[];
  tags?: GitTagInfo[];
  remotes?: GitRemoteInfo[];
  stashes: GitStashEntry[];
  changelists?: GitChangelist[];
  conflictCount: number;
}

export interface GitRepoSummary {
  repoRoot: string;
  name: string;
  relPath: string;
  branch: string;
  detached: boolean;
  upstream?: string;
  ahead: number;
  behind: number;
  stagedCount: number;
  unstagedCount: number;
  untrackedCount: number;
  conflictCount: number;
  changeCount: number;
  isRoot: boolean;
  files: FileStatusEntry[];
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
  changedFiles?: CommitFileChange[];
}

export interface CommitGraphPage {
  commits: GraphCommitNode[];
  maxLanes: number;
  hasMore: boolean;
}

export interface CommitFileChange {
  path: string;
  oldPath?: string | null;
  status: string;
  additions: number;
  deletions: number;
  isBinary?: boolean;
}

export interface GitOperationOutcome {
  status: "completed" | "conflicted";
  headOid?: string | null;
  conflictedFiles: string[];
  message: string;
}

export interface FileHistoryEntry {
  oid: string;
  shortOid: string;
  author: string;
  email: string;
  timestamp: string;
  relativeTime: string;
  subject: string;
  body: string;
}

export interface BlameLine {
  lineno: number;
  oid: string;
  shortOid: string;
  author: string;
  email: string;
  timestamp: string;
  relativeTime: string;
  summary: string;
  content: string;
}

export interface ReflogEntry {
  selector: string;
  oid: string;
  shortOid: string;
  action: string;
  message: string;
  timestamp: string;
  relativeTime: string;
}

export interface GeneratedCommitMessage {
  subject: string;
  body: string;
  source: "ai" | "heuristic";
  model?: string | null;
}

export interface GitWorktreeEntry {
  path: string;
  headOid?: string | null;
  shortOid?: string | null;
  branch?: string | null;
  isMain: boolean;
  isBare: boolean;
  isDetached: boolean;
  isLocked: boolean;
  lockReason?: string | null;
  isPrunable: boolean;
  prunableReason?: string | null;
}

export interface GitRepoConfigSnapshot {
  userName?: string | null;
  userEmail?: string | null;
  pullRebase?: string | null;
  coreAutocrlf?: string | null;
  commitGpgsign?: string | null;
  defaultBranch?: string | null;
}

export interface GitPatchApplyResult {
  ok: boolean;
  checkOnly: boolean;
  message: string;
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

export interface RouteField { name:string; ty:string; location:string; required:boolean | null }
export interface RouteContract {
  params:RouteField[]; requestType:string; responseType:string; requestFields:RouteField[]; responseFields:RouteField[];
}
export interface ScanStats {
  files:number; parsed:number; reused:number; elapsedMs:number; warnings:number; skipped:number; issues:string[];
}
export interface DiscoveredRoute {
  contract?: RouteContract;
  summary?: string | null;
  group?: string | null;
  queryParams?: string[];
  bodyKind?: "json" | "none" | "multipart" | null;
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

export interface HttpCollectionsBundle {
  requests: HttpRequestSpec[];
  environments: EnvironmentProfile[];
  history: HttpHistoryItem[];
}

/* ======================== core-ops ======================== */

export type OpsAuthKind = "key" | "password" | "inline_key" | "keyboard_interactive" | "agent";
export type TunnelKind = "local" | "remote" | "dynamic";

export interface AgentKeyInfoDto {
  algorithm: string;
  fingerprint: string;
  comment: string;
}

export interface AgentStatusDto {
  available: boolean;
  location: string;
  keys: AgentKeyInfoDto[];
  error?: string | null;
}

export interface TunnelRuleDto {
  id: string;
  name: string;
  kind: TunnelKind;
  bindAddr: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
  autoStart: boolean;
}

export interface TunnelRuntimeDto {
  rule: TunnelRuleDto;
  active: boolean;
  activeConnections: number;
  totalConnections: number;
  statusText: string;
}

export interface HostProfileDto {
  id: string;
  name: string;
  host: string;
  port: number;
  username: string;
  authKind: OpsAuthKind;
  keyPath?: string;
  password?: string;
  passphrase?: string;
  inlineKeyPem?: string;
  hasPassword?: boolean;
  hasPassphrase?: boolean;
  regionTag?: string;
  group?: string;
  color?: string;
  notes?: string;
  proxyUrl?: string;
  jumpHostIds?: string[];
  termType?: string;
  keepaliveSecs?: number;
  enableCwdTracking?: boolean;
  mcpAccess?: boolean;
  tunnels?: TunnelRuleDto[];
  sftpBookmarks?: string[];
  sftpRecentPaths?: string[];
  lastConnectedAt?: string;
  latencyMs?: number;
  status: "online" | "degraded" | "offline" | "untested";
}

export interface HostKeyPromptPayload {
  kind: "unknown" | "changed";
  host: string;
  port: number;
  algorithm: string;
  fingerprint: string;
  expectedFingerprint: string | null;
  opensshKey: string;
}

export interface KnownHostEntryDto {
  hostPort: string;
  algorithm: string;
  fingerprint: string;
  opensshKey: string;
}

export interface ConnectionTestResultDto {
  ok: boolean;
  latencyMs: number;
  fingerprint?: string | null;
  keyAlgorithm?: string | null;
  hostKeyStatus: string;
  osBanner?: string | null;
  hostname?: string | null;
  error?: string | null;
}

export interface ImportedSshHostDto {
  alias: string;
  hostname: string;
  user: string;
  port: number;
  identityFile?: string | null;
  proxyJump?: string | null;
  alreadyExists: boolean;
}

export interface SshShellSessionDto {
  sessionId: string;
  hostId: string;
  title: string;
}

export interface SshShellAttachSnapshotDto {
  backlog: string;
  seq: number;
  exited: boolean;
  exitCode: number | null;
  cwd: string | null;
  atPrompt?: boolean;
}

export interface DiskMountSummary {
  filesystem: string;
  mountPoint: string;
  usedGb: number;
  totalGb: number;
  usedPercent: number;
}

export interface HostSystemInfoDto {
  osName: string;
  kernel: string;
  arch: string;
  hostname: string;
  cpuModel: string;
  cpuCores: number;
  ipAddresses: string;
}

export interface RemoteProcessDto {
  pid: number;
  user: string;
  cpuPercent: number;
  memPercent: number;
  rssKb: number;
  command: string;
  ports: string[];
}

export interface ContainerSummary {
  id: string;
  name: string;
  image: string;
  status: string;
  state: "running" | "restarting" | "exited" | string;
  ports: string;
  cpuPercent?: string | null;
  memUsage?: string | null;
}

export interface HostMetricsDto {
  hostId: string;
  collectedAt: string;
  cpuUsagePercent: number;
  cpuHistory: number[];
  memHistory?: number[];
  netRxBps?: number;
  netTxBps?: number;
  netRxHistory?: number[];
  netTxHistory?: number[];
  memUsedMb: number;
  memTotalMb: number;
  swapUsedMb?: number;
  swapTotalMb?: number;
  diskUsedGb: number;
  diskTotalGb: number;
  diskMount: string;
  disks?: DiskMountSummary[];
  loadAvg: [number, number, number];
  uptimeHuman: string;
  systemInfo?: HostSystemInfoDto | null;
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
  level: "debug" | "info" | "warn" | "error";
  service: string;
  text: string;
}

export interface DiscoveredLogFileDto {
  path: string;
  sizeBytes: number;
}

export interface DiscoveredLogSourcesDto {
  systemdUnits: string[];
  logFiles: DiscoveredLogFileDto[];
}

export type RemoteFilePreviewDto =
  | {
      mode: "text";
      content: string;
      fileSize: number;
      truncated: boolean;
      editable: boolean;
    }
  | {
      mode: "binary";
      inspection: BinaryInspectionDto;
      hexWindow: HexWindowDto;
      fileSize: number;
    };

export interface SftpEntry {
  name: string;
  path: string;
  isDir: boolean;
  size: number;
  permissions: string;
  permissionsOctal?: string | null;
  modifiedAt: string;
}

export interface SftpTransferItem {
  transferId: string;
  hostId: string;
  direction: "upload" | "download";
  name: string;
  bytesDone: number;
  totalBytes: number;
  speedBps: number;
  status: "running" | "done" | "cancelled" | "failed";
}

export interface DeployRecipeStep {
  name: string;
  command: string;
  status?: "pending" | "running" | "success" | "failed";
  output?: string;
  durationMs?: number;
}

export interface DeployRecipeDto {
  id: string;
  name: string;
  description: string;
  hostId: string;
  targetDir: string;
  createCheckpointBeforeDeploy: boolean;
  steps: DeployRecipeStep[];
  failureDiagnostic?: DiagnosticContext | null;
}

export interface QuickCommandDto {
  id: string;
  name: string;
  command: string;
  group: string;
  sendEnter: boolean;
}

export interface AuditEntryDto {
  v: number;
  seq: number;
  ts: string;
  action: string;
  hostId?: string | null;
  hostLabel?: string | null;
  hostAddr?: string | null;
  summary: string;
  ok: boolean;
  detail?: string | null;
  durationMs: number;
  prev: string;
  hash: string;
}

export interface AuditQueryResultDto {
  entries: AuditEntryDto[];
  chainValid: boolean;
  totalRecords: number;
  brokenAtSeq?: number | null;
}

export type OpsMcpAuthMode = "bearer_token" | "oauth_jwks";

export interface OpsMcpOAuthSettingsDto {
  issuer: string;
  resource: string;
  jwksFile: string;
  requiredScope: string;
  allowedSubjects: string[];
}

export interface OpsMcpSettingsDto {
  enabled: boolean;
  autoStartHttp: boolean;
  httpBind: string;
  authMode: OpsMcpAuthMode;
  hasBearerToken: boolean;
  bearerTokenPreview: string;
  allowedOrigins: string[];
  oauth: OpsMcpOAuthSettingsDto;
  readOnlyMode: boolean;
  useSavedCredentials: boolean;
  allowCommands: boolean;
  allowSudo: boolean;
  allowFileTransfers: boolean;
  allowFileWrites: boolean;
  allowDestructiveOps: boolean;
  allowDeployRecipes: boolean;
  allowConfigImport: boolean;
  auditEnabled: boolean;
  commandGuardrailEnabled: boolean;
  extraBlockedPatterns: string[];
}

export interface OpsMcpToolCatalogItemDto {
  name: string;
  category: string;
  description: string;
  readOnly: boolean;
  destructive: boolean;
  enabled: boolean;
  blockedReason?: string | null;
  inputSchema: Record<string, unknown>;
}

export interface OpsMcpCallEventDto {
  id: string;
  ts: string;
  transport: string;
  tool: string;
  hostId?: string | null;
  hostLabel?: string | null;
  summary: string;
  ok: boolean;
  error?: string | null;
  durationMs: number;
  subject?: string | null;
}

export interface OpsMcpStatusDto {
  running: boolean;
  endpointUrl: string;
  activeSessions: number;
  totalRequests: number;
  totalToolCalls: number;
  hostsCount: number;
  exposedHostsCount: number;
  dataDir: string;
  stdioBinaryPath: string;
  stdioBinaryFound: boolean;
  settings: OpsMcpSettingsDto;
  tools: OpsMcpToolCatalogItemDto[];
  recentCalls: OpsMcpCallEventDto[];
}

/* ======================== core-db ======================== */

export type DbEngine =
  | "postgres"
  | "mysql"
  | "mariadb"
  | "sqlite"
  | "mssql"
  | "clickhouse"
  | "redis"
  | "mongodb";

export type DbEnvironment = "local" | "dev" | "staging" | "production";
export type DbTlsMode = "disable" | "prefer" | "require" | "verify_ca" | "verify_full";
export type DbExportFormat = "csv" | "json" | "sql_insert" | "markdown";

export interface DbConnectionProfileDto {
  id: string;
  name: string;
  group: string;
  engine: DbEngine;
  environment: DbEnvironment;
  host: string;
  port: number;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  hasPassword?: boolean;
  filePath?: string | null;
  authSource?: string | null;
  uri?: string | null;
  hasUri?: boolean;
  tlsMode: DbTlsMode;
  readOnly: boolean;
  mcpAccess: boolean;
  sshHostId?: string | null;
  connectTimeoutSecs: number;
  notes?: string | null;
  lastConnectedAt?: string | null;
  latencyMs?: number | null;
  serverVersion?: string | null;
  status: "online" | "offline" | "untested" | string;
}

export interface ParsedDbUriDto {
  engine: DbEngine;
  host: string;
  port: number;
  database?: string | null;
  username?: string | null;
  password?: string | null;
  filePath?: string | null;
  authSource?: string | null;
  tlsMode: DbTlsMode;
}

export interface DbConnectionTestResultDto {
  ok: boolean;
  latencyMs: number;
  serverVersion?: string | null;
  currentDatabase?: string | null;
  error?: string | null;
}

export interface DbObjectSummaryDto {
  name: string;
  objectType: "table" | "view" | "collection" | "redis_db" | "materialized_view" | string;
  schema?: string | null;
  database?: string | null;
  rowEstimate?: number | null;
  sizeBytes?: number | null;
  comment?: string | null;
}

export interface DbSchemaNodeDto {
  name: string;
  tables: DbObjectSummaryDto[];
  views: DbObjectSummaryDto[];
}

export interface DbDatabaseNodeDto {
  name: string;
  schemas: DbSchemaNodeDto[];
  isCurrent: boolean;
}

export interface DbSchemaTreeDto {
  connectionId: string;
  engine: DbEngine;
  databases: DbDatabaseNodeDto[];
  fetchedAt: string;
}

export interface DbColumnInfoDto {
  name: string;
  dataType: string;
  nullable: boolean;
  defaultValue?: string | null;
  isPrimaryKey: boolean;
  isUnique: boolean;
  comment?: string | null;
}

export interface DbIndexInfoDto {
  name: string;
  columns: string[];
  isUnique: boolean;
  isPrimary: boolean;
  indexType?: string | null;
}

export interface DbForeignKeyInfoDto {
  name: string;
  columns: string[];
  referencedTable: string;
  referencedColumns: string[];
  onUpdate?: string | null;
  onDelete?: string | null;
}

export interface DbTableStructureDto {
  database?: string | null;
  schema?: string | null;
  table: string;
  columns: DbColumnInfoDto[];
  indexes: DbIndexInfoDto[];
  foreignKeys: DbForeignKeyInfoDto[];
  ddl?: string | null;
  rowEstimate?: number | null;
}

export interface DbResultColumnDto {
  name: string;
  dataType: string;
}

export interface DbQueryResultDto {
  columns: DbResultColumnDto[];
  rows: unknown[][];
  affectedRows?: number | null;
  durationMs: number;
  truncated: boolean;
  totalEstimate?: number | null;
  statementKind: string;
  message?: string | null;
}

export interface DbExplainResultDto {
  engine: DbEngine;
  format: "json" | "text" | string;
  planText: string;
  durationMs: number;
}

export interface DbTableDataRequestDto {
  database?: string | null;
  schema?: string | null;
  table: string;
  limit: number;
  offset: number;
  orderBy?: string | null;
  orderDir?: "asc" | "desc" | null;
  filterWhere?: string | null;
}

export type DbRowMutationDto =
  | { op: "insert"; values: Record<string, unknown> }
  | { op: "update"; primary_key: Record<string, unknown>; changes: Record<string, unknown> }
  | { op: "delete"; primary_key: Record<string, unknown> };

export interface DbActiveSessionDto {
  id: string;
  user: string;
  database: string;
  state: string;
  durationMs?: number | null;
  query: string;
}

export interface DbServerMetricsDto {
  connectionId: string;
  engine: DbEngine;
  version: string;
  uptimeSeconds?: number | null;
  activeConnections?: number | null;
  maxConnections?: number | null;
  memoryUsedBytes?: number | null;
  cacheHitRatio?: number | null;
  databaseCount?: number | null;
  extra: Array<[string, string]>;
  activeSessions: DbActiveSessionDto[];
  collectedAt: string;
}

export interface RedisKeySummaryDto {
  key: string;
  keyType: string;
  ttl: number;
  sizeHint?: number | null;
}

export interface RedisScanResultDto {
  dbIndex: number;
  cursor: string;
  finished: boolean;
  keys: RedisKeySummaryDto[];
  totalDbKeys?: number | null;
}

export interface RedisKeyDetailDto {
  key: string;
  keyType: string;
  ttl: number;
  value: unknown;
  encoding?: string | null;
  memoryBytes?: number | null;
}

export interface RedisSetKeyInputDto {
  dbIndex: number;
  key: string;
  keyType: "string" | "hash" | "list" | "set" | "zset";
  value: unknown;
  ttl?: number | null;
}

export interface MongoQueryRequestDto {
  database: string;
  collection: string;
  operation: "find" | "aggregate" | "count" | "distinct";
  filter?: Record<string, unknown> | null;
  sort?: Record<string, unknown> | null;
  projection?: Record<string, unknown> | null;
  pipeline?: Record<string, unknown>[] | null;
  field?: string | null;
  limit: number;
  skip: number;
}

export interface MongoMutateRequestDto {
  database: string;
  collection: string;
  operation: "insert_one" | "update_one" | "delete_one";
  filter?: Record<string, unknown> | null;
  document?: Record<string, unknown> | null;
}

export interface SavedQueryDto {
  id: string;
  name: string;
  connectionId?: string | null;
  engine?: DbEngine | null;
  database?: string | null;
  query: string;
  description?: string | null;
  updatedAt: string;
}

export interface QueryHistoryEntryDto {
  id: string;
  connectionId: string;
  connectionName: string;
  engine: DbEngine;
  database?: string | null;
  query: string;
  ok: boolean;
  errorMessage?: string | null;
  rowCount?: number | null;
  durationMs: number;
  executedAt: string;
}

export interface DbAuditEntryDto {
  v: number;
  seq: number;
  ts: string;
  action: string;
  connectionId?: string | null;
  connectionName?: string | null;
  engine?: string | null;
  summary: string;
  ok: boolean;
  detail?: string | null;
  durationMs: number;
  prev: string;
  hash: string;
}

export interface DbAuditQueryResultDto {
  entries: DbAuditEntryDto[];
  chainValid: boolean;
  totalRecords: number;
  brokenAtSeq?: number | null;
}

export type DbMcpAuthMode = "bearer_token" | "oauth_jwks";

export interface DbMcpOAuthSettingsDto {
  issuer: string;
  resource: string;
  jwksFile: string;
  requiredScope: string;
  allowedSubjects: string[];
}

export interface DbMcpSettingsDto {
  enabled: boolean;
  autoStartHttp: boolean;
  httpBind: string;
  authMode: DbMcpAuthMode;
  hasBearerToken: boolean;
  bearerTokenPreview: string;
  allowedOrigins: string[];
  oauth: DbMcpOAuthSettingsDto;
  readOnlyMode: boolean;
  allowWriteQueries: boolean;
  allowDdl: boolean;
  allowExplain: boolean;
  maxRows: number;
  auditEnabled: boolean;
  guardrailEnabled: boolean;
  extraBlockedPatterns: string[];
}

export interface DbMcpToolCatalogItemDto {
  name: string;
  category: string;
  description: string;
  readOnly: boolean;
  enabled: boolean;
  disabledReason?: string | null;
}

export interface DbMcpCallEventDto {
  id: string;
  ts: string;
  frontend: string;
  tool: string;
  connectionId?: string | null;
  connectionName?: string | null;
  ok: boolean;
  durationMs: number;
  summary: string;
  error?: string | null;
}

export interface DbMcpStatusDto {
  running: boolean;
  endpointUrl: string;
  activeSessions: number;
  totalRequests: number;
  totalToolCalls: number;
  connectionsCount: number;
  exposedConnectionsCount: number;
  dataDir: string;
  stdioBinaryPath: string;
  stdioBinaryFound: boolean;
  settings: DbMcpSettingsDto;
  tools: DbMcpToolCatalogItemDto[];
  recentCalls: DbMcpCallEventDto[];
}

/* ======================== In-App Updater ======================== */

export type UpdateChannel = "stable" | "beta";

export type InstallKind =
  | "nsis"
  | "msi"
  | "portable"
  | "dev"
  | "macos_app"
  | "linux";

export type DeliveryMode = "in_app" | "download_installer" | "release_page";

export type UpdatePhase =
  | "idle"
  | "checking"
  | "up_to_date"
  | "available"
  | "downloading"
  | "verifying"
  | "ready"
  | "installing"
  | "error";

export interface UpdatePlatformAssetDto {
  key: string;
  url: string;
  mirrorUrl?: string | null;
  filename: string;
  size: number;
  sha256?: string | null;
}

export interface UpdateReleaseDto {
  version: string;
  tagName: string;
  pubDate?: string | null;
  channel: UpdateChannel;
  notes: string;
  notesZh: string;
  releaseUrl: string;
  downloadPageUrl: string;
  asset?: UpdatePlatformAssetDto | null;
}

export interface UpdateProgressDto {
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  speedBps: number;
}

export interface UpdateSettingsDto {
  autoCheck: boolean;
  checkIntervalHours: number;
  channel: UpdateChannel;
  skippedVersion?: string | null;
  lastCheckedAt?: string | null;
}

export interface UpdateSettingsPatch {
  autoCheck?: boolean;
  checkIntervalHours?: number;
  channel?: UpdateChannel;
  skippedVersion?: string | null;
}

export interface UpdateSnapshotDto {
  currentVersion: string;
  platform: string;
  arch: string;
  installKind: InstallKind;
  deliveryMode: DeliveryMode;
  phase: UpdatePhase;
  source?: string | null;
  availableRelease?: UpdateReleaseDto | null;
  progress?: UpdateProgressDto | null;
  stagedFilePath?: string | null;
  error?: string | null;
  lastInstallError?: string | null;
  settings: UpdateSettingsDto;
}
