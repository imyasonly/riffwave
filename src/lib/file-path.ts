export function isAbsoluteFilePath(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  // Windows drive path (C:\ or C:/) or UNC path (\\server\share)
  if (/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith("\\\\")) return true;
  // POSIX absolute path
  if (s.startsWith("/")) return true;
  return false;
}

export function normalizePathSlashes(raw: string): string {
  return raw.trim().replace(/\\/g, "/");
}

export function normalizePathForCompare(raw: string): string {
  let s = normalizePathSlashes(raw);
  while (s.length > 1 && s.endsWith("/")) {
    // Preserve Windows drive root like "C:/"
    if (s.length === 3 && /^[a-zA-Z]:\/$/.test(s)) break;
    s = s.slice(0, -1);
  }
  const isWinLike =
    /^[a-zA-Z]:/.test(s) ||
    s.startsWith("//") ||
    (typeof navigator !== "undefined" && /win/i.test(navigator.platform || navigator.userAgent));
  return isWinLike ? s.toLowerCase() : s;
}

export function getPathBasename(raw: string): string {
  const s = normalizePathSlashes(raw).replace(/\/+$/, "");
  if (!s) return "";
  const idx = s.lastIndexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

export function getPathDirname(raw: string): string {
  const s = normalizePathSlashes(raw).replace(/\/+$/, "");
  if (!s) return "";
  const idx = s.lastIndexOf("/");
  if (idx < 0) return "";
  if (idx === 0) return "/";
  // Preserve Windows drive root like "C:/"
  if (idx === 2 && /^[a-zA-Z]:/.test(s)) return `${s.slice(0, 2)}/`;
  return s.slice(0, idx);
}

/**
 * If `absoluteFilePath` resides inside `workspacePath`, returns its normalized
 * workspace-relative forward-slash path; otherwise returns `null`.
 */
export function toWorkspaceRelativePath(
  workspacePath: string,
  absoluteFilePath: string
): string | null {
  const ws = workspacePath.trim();
  const abs = absoluteFilePath.trim();
  if (!ws || !abs || !isAbsoluteFilePath(abs)) return null;

  const wsCmp = normalizePathForCompare(ws);
  const absCmp = normalizePathForCompare(abs);
  const prefix = wsCmp.endsWith("/") ? wsCmp : `${wsCmp}/`;
  if (!absCmp.startsWith(prefix)) return null;

  const absSlash = normalizePathSlashes(abs);
  const wsLen = normalizePathSlashes(ws).replace(/\/+$/, "").length;
  return absSlash.slice(wsLen).replace(/^\/+/, "");
}

/**
 * Splits a tab file path into `(root, rel, isExternal)` suitable for `core-code`
 * Tauri commands (`code_read_window`, `code_read_full_text`, `code_write_file`, etc.).
 */
export function splitFileForFs(
  workspacePath: string,
  tabPath: string
): { root: string; rel: string; isExternal: boolean } {
  const trimmed = tabPath.trim();
  if (!isAbsoluteFilePath(trimmed)) {
    return {
      root: workspacePath,
      rel: normalizePathSlashes(trimmed),
      isExternal: false,
    };
  }

  const slash = normalizePathSlashes(trimmed);
  // Windows drive root file, e.g. C:/foo.log
  const winDriveMatch = slash.match(/^([a-zA-Z]:)\/([^/]+)$/);
  if (winDriveMatch) {
    return {
      root: `${winDriveMatch[1]}/`,
      rel: winDriveMatch[2],
      isExternal: true,
    };
  }

  const dir = getPathDirname(slash);
  const base = getPathBasename(slash);
  return {
    root: dir || "/",
    rel: base,
    isExternal: true,
  };
}
