export type WorkspaceId = "ai" | "code" | "git" | "api" | "ops";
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
    id: "obsidian",
    name: "玄曜石墨",
    subtitle: "Linear × Zed · 深灰克制",
    mode: "dark",
    swatches: ["#0b0c0e", "#17191e", "#e56b24"],
  },
  {
    id: "paper",
    name: "暖纸编辑",
    subtitle: "Claude × Cursor · 温润纸感",
    mode: "light",
    swatches: ["#f5f4ee", "#faf9f5", "#c85a32"],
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
