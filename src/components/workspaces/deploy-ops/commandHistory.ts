export const OPS_CMD_HISTORY_STORAGE_KEY = "rw.ops.cmdHistory.v1";
export const MAX_CMD_HISTORY = 200;

export function loadCommandHistory(
  storage?: Pick<Storage, "getItem">
): string[] {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    const raw = store?.getItem(OPS_CMD_HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(-MAX_CMD_HISTORY);
  } catch {
    return [];
  }
}

export function saveCommandHistory(
  items: string[],
  storage?: Pick<Storage, "setItem">
): void {
  try {
    const store = storage ?? (typeof localStorage !== "undefined" ? localStorage : undefined);
    store?.setItem(OPS_CMD_HISTORY_STORAGE_KEY, JSON.stringify(items.slice(-MAX_CMD_HISTORY)));
  } catch {
    // ignore storage errors
  }
}

export function pushCommandHistory(
  history: string[],
  rawCommand: string,
  maxItems = MAX_CMD_HISTORY
): string[] {
  const trimmed = rawCommand.trim();
  if (!trimmed) return history;
  const deduped = history.filter((item) => item !== trimmed);
  deduped.push(trimmed);
  if (maxItems <= 0) return [];
  return deduped.length > maxItems ? deduped.slice(-maxItems) : deduped;
}

export function removeCommandHistoryItem(
  history: string[],
  command: string
): string[] {
  return history.filter((item) => item !== command);
}

export function filterCommandHistory(
  history: string[],
  query: string
): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return history;
  return history.filter((item) => item.toLowerCase().includes(q));
}

export function formatCommandPreview(command: string): string {
  return command.replace(/\r?\n/g, " ↵ ").replace(/\s+/g, " ").trim();
}
