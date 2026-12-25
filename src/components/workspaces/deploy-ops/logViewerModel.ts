import type { LogStreamLine } from "@/types/riffwave";

export type LogSeverity = "error" | "warn" | "info" | "debug";

export interface ParsedLogLine {
  id: string;
  lineNumber: number;
  timestamp: string;
  service: string;
  level: LogSeverity;
  rawText: string;
  cleanText: string;
  message: string;
  jsonPretty: string | null;
}

export interface LogFilterOptions {
  level: "all" | LogSeverity;
  query: string;
  useRegex: boolean;
  caseSensitive: boolean;
}

export interface LogFilterResult {
  items: ParsedLogLine[];
  counts: {
    total: number;
    error: number;
    warn: number;
    info: number;
    debug: number;
  };
  errorRowIndices: number[];
  regexError: string | null;
}

const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

/** Removes ANSI SGR/CSI escape codes commonly emitted by Docker/Spring/Node logs. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

const TIMESTAMP_PATTERNS: RegExp[] = [
  // Bracketed ISO or datetime: [2026-12-25 14:20:01.123] or [2026-12-25T14:20:01Z]
  /^\[(\d{4}[-/]\d{2}[-/]\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?(?:Z|[+-]\d{2}:?\d{2})?)\]\s*/,
  // ISO-8601: 2026-12-25T14:20:01.123Z / +08:00 / +0800
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[.,]\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)\s+/,
  // Spring / Logback / Nginx / MySQL: 2026-12-25 14:20:01.123 or 2026/12/25 14:20:01
  /^(\d{4}[-/]\d{2}[-/]\d{2}\s+\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+/,
  // Syslog: Dec 25 14:20:01
  /^([A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2})\s+/,
  // Time only: 14:20:01.123 or 14:20:01
  /^(\d{2}:\d{2}:\d{2}(?:[.,]\d{1,6})?)\s+/,
];

/** Extracts a leading timestamp from a cleaned log line without duplicating it. */
export function extractLogTimestamp(text: string): { timestamp: string; rest: string } {
  for (const re of TIMESTAMP_PATTERNS) {
    const match = re.exec(text);
    if (match && match[1]) {
      return {
        timestamp: match[1],
        rest: text.slice(match[0].length),
      };
    }
  }
  return { timestamp: "", rest: text };
}

const ERROR_TOKEN_RE =
  /\b(FATAL|ERROR|CRIT(?:ICAL)?|PANIC|EXCEPTION|TRACEBACK|SEGFAULT|OOMKILLED)\b|"level"\s*:\s*"(?:error|fatal|critical)"|\[(?:ERR|ERROR|FATAL|CRIT)\]|\s50[0-4]\s/i;
const WARN_TOKEN_RE =
  /\b(WARN(?:ING)?)\b|"level"\s*:\s*"warn(?:ing)?"|\[(?:WRN|WARN|WARNING)\]/i;
const DEBUG_TOKEN_RE =
  /\b(DEBUG|TRACE)\b|"level"\s*:\s*"(?:debug|trace)"|\[(?:DBG|DEBUG|TRACE)\]/i;

/** Infers normalized severity combining backend classification and structured text cues. */
export function inferLogLevel(backendLevel: string, cleanText: string): LogSeverity {
  const b = (backendLevel || "").toLowerCase();
  if (b === "error" || b === "fatal") return "error";
  if (b === "warn" || b === "warning") return "warn";
  if (b === "debug" || b === "trace") return "debug";

  if (ERROR_TOKEN_RE.test(cleanText)) return "error";
  if (WARN_TOKEN_RE.test(cleanText)) return "warn";
  if (DEBUG_TOKEN_RE.test(cleanText)) return "debug";
  return "info";
}

/**
 * Safely extracts and pretty-prints the first valid JSON object embedded in a log line
 * (minimum length 12 chars to ignore trivial `{}` placeholders).
 */
export function tryExtractPrettyJson(cleanText: string): string | null {
  const start = cleanText.indexOf("{");
  const end = cleanText.lastIndexOf("}");
  if (start < 0 || end <= start || end - start + 1 < 12) return null;
  const candidate = cleanText.slice(start, end + 1);
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object") {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    return null;
  }
  return null;
}

/** Parses raw backend `LogStreamLine` items into structured display rows. */
export function parseLogLines(lines: readonly LogStreamLine[]): ParsedLogLine[] {
  return lines.map((line, index) => {
    const cleanText = stripAnsi(line.text ?? "");
    const extracted = extractLogTimestamp(cleanText);
    const timestamp = extracted.timestamp || (line.timestamp ?? "").trim();
    const message = extracted.timestamp ? extracted.rest : cleanText;
    const level = inferLogLevel(line.level, cleanText);
    const jsonPretty = tryExtractPrettyJson(cleanText);
    return {
      id: line.id || `log-${index}`,
      lineNumber: index + 1,
      timestamp,
      service: line.service || "system",
      level,
      rawText: line.text ?? "",
      cleanText,
      message,
      jsonPretty,
    };
  });
}

function buildSearchMatcher(
  query: string,
  useRegex: boolean,
  caseSensitive: boolean
): { test: (line: ParsedLogLine) => boolean; error: string | null } {
  const q = query.trim();
  if (!q) return { test: () => true, error: null };

  if (useRegex) {
    try {
      const re = new RegExp(q, caseSensitive ? "" : "i");
      return {
        test: (line) => re.test(line.cleanText) || re.test(line.service),
        error: null,
      };
    } catch (err) {
      return {
        test: () => false,
        error: err instanceof Error ? err.message : "无效正则表达式",
      };
    }
  }

  if (caseSensitive) {
    return {
      test: (line) => line.cleanText.includes(q) || line.service.includes(q),
      error: null,
    };
  }
  const lower = q.toLowerCase();
  return {
    test: (line) =>
      line.cleanText.toLowerCase().includes(lower) || line.service.toLowerCase().includes(lower),
    error: null,
  };
}

/** Filters parsed logs by level and keyword/regex while computing live level counts. */
export function filterLogs(
  parsed: readonly ParsedLogLine[],
  opts: LogFilterOptions
): LogFilterResult {
  const matcher = buildSearchMatcher(opts.query, opts.useRegex, opts.caseSensitive);
  const counts = { total: 0, error: 0, warn: 0, info: 0, debug: 0 };
  const items: ParsedLogLine[] = [];
  const errorRowIndices: number[] = [];

  for (let i = 0; i < parsed.length; i++) {
    const line = parsed[i];
    if (!matcher.test(line)) continue;
    counts.total += 1;
    counts[line.level] += 1;
    if (opts.level === "all" || line.level === opts.level) {
      if (line.level === "error") errorRowIndices.push(items.length);
      items.push(line);
    }
  }

  return {
    items,
    counts,
    errorRowIndices,
    regexError: matcher.error,
  };
}

/**
 * Splits `text` into non-overlapping highlighted segments.
 * Guards against zero-length regex matches to guarantee termination.
 */
export function highlightLogMessage(
  text: string,
  query: string,
  useRegex: boolean,
  caseSensitive: boolean
): Array<{ text: string; hit: boolean }> {
  const q = query.trim();
  if (!q || !text) return [{ text, hit: false }];

  let re: RegExp;
  try {
    if (useRegex) {
      re = new RegExp(q, caseSensitive ? "g" : "gi");
    } else {
      const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      re = new RegExp(escaped, caseSensitive ? "g" : "gi");
    }
  } catch {
    return [{ text, hit: false }];
  }

  const out: Array<{ text: string; hit: boolean }> = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let guard = 0;

  while ((match = re.exec(text)) !== null && guard < 200) {
    guard += 1;
    const hitText = match[0];
    if (hitText.length === 0) {
      re.lastIndex += 1;
      continue;
    }
    if (match.index > lastIndex) {
      out.push({ text: text.slice(lastIndex, match.index), hit: false });
    }
    out.push({ text: hitText, hit: true });
    lastIndex = match.index + hitText.length;
  }

  if (lastIndex < text.length) {
    out.push({ text: text.slice(lastIndex), hit: false });
  }
  return out.length > 0 ? out : [{ text, hit: false }];
}

/** Formats parsed log lines into a clean plain-text `.log` export payload. */
export function formatLogsForExport(lines: readonly ParsedLogLine[]): string {
  return lines
    .map((l) => {
      const ts = l.timestamp ? `[${l.timestamp}] ` : "";
      return `${ts}[${l.level.toUpperCase()}] [${l.service}] ${l.message}`;
    })
    .join("\n");
}
