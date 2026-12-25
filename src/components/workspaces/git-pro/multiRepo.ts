import type { GitRepoSummary } from "../../../types/riffwave";

/**
 * Normalizes a filesystem path into a deterministic comparison key:
 * - Converts backslashes to forward slashes
 * - Trims trailing slashes (preserving drive root like `C:/` or `/`)
 * - Lowercases Windows drive-letter paths for case-insensitive matching
 */
export function normalizeRepoKey(path: string): string {
  let s = path.trim().replace(/\\/g, "/");
  while (s.length > 1 && s.endsWith("/")) {
    if (s.length === 3 && s[1] === ":") break;
    s = s.slice(0, -1);
  }
  if (/^[A-Za-z]:(\/|$)/.test(s)) {
    s = s.toLowerCase();
  }
  return s;
}

function isAbsoluteLike(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

/**
 * Joins a workspace root and a relative path with forward slashes.
 */
function joinSlash(base: string, rel: string): string {
  const b = base.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!b) return r;
  if (!r) return b;
  return `${b}/${r}`;
}

/**
 * Picks the initial active repository when a workspace is loaded or rescanned.
 * Priority:
 * 1. Persisted `savedRepoRoot` (if still present in `repos`)
 * 2. Repository at workspace root (`isRoot === true`)
 * 3. First repository with pending changes (`changeCount > 0`)
 * 4. First discovered repository
 */
export function pickInitialActiveRepo(
  repos: readonly GitRepoSummary[],
  savedRepoRoot?: string | null
): string {
  if (repos.length === 0) return "";
  if (savedRepoRoot) {
    const savedKey = normalizeRepoKey(savedRepoRoot);
    const hit = repos.find((r) => normalizeRepoKey(r.repoRoot) === savedKey);
    if (hit) return hit.repoRoot;
  }
  const rootRepo = repos.find((r) => r.isRoot);
  if (rootRepo) return rootRepo.repoRoot;
  const changed = repos.find((r) => r.changeCount > 0);
  if (changed) return changed.repoRoot;
  return repos[0].repoRoot;
}

/**
 * Resolves which repository owns `filePath` (accepting either a workspace-relative
 * path or an absolute path). Picks the deepest (longest prefix) matching repo so
 * nested repositories / submodules take precedence over enclosing repositories.
 */
export function resolveOwningRepo(
  workspacePath: string,
  filePath: string,
  repos: readonly GitRepoSummary[]
): { repo: GitRepoSummary; repoRelPath: string } | null {
  if (!filePath || repos.length === 0) return null;
  const cleaned = filePath.replace(/\\/g, "/");
  const absFile = isAbsoluteLike(cleaned) ? cleaned : joinSlash(workspacePath, cleaned);
  const absKey = normalizeRepoKey(absFile);

  let bestRepo: GitRepoSummary | null = null;
  let bestKeyLen = -1;
  let bestRelPath = "";

  for (const repo of repos) {
    const repoNorm = repo.repoRoot.replace(/\\/g, "/").replace(/\/+$/, "");
    const repoKey = normalizeRepoKey(repoNorm);
    const prefix = repoKey.endsWith("/") ? repoKey : `${repoKey}/`;

    if (absKey === repoKey) {
      if (repoKey.length > bestKeyLen) {
        bestRepo = repo;
        bestKeyLen = repoKey.length;
        bestRelPath = "";
      }
      continue;
    }

    if (absKey.startsWith(prefix) && repoKey.length > bestKeyLen) {
      bestRepo = repo;
      bestKeyLen = repoKey.length;
      bestRelPath = absFile.slice(repoNorm.length).replace(/^\/+/, "");
    }
  }

  if (!bestRepo) return null;
  return { repo: bestRepo, repoRelPath: bestRelPath };
}

/**
 * Partitions discovered repositories into the Winc-style Changes sidebar sections:
 * - `activeRepo`: the currently selected repository (full staging & commit controls)
 * - `changedRepos`: other repositories with `changeCount > 0`
 * - `quietRepos`: other repositories with `changeCount === 0`
 * - `anyChanged`: whether any repository in `repos` has pending changes
 */
export function partitionReposForChangesView(
  repos: readonly GitRepoSummary[],
  activeRepoRoot: string
): {
  activeRepo: GitRepoSummary | null;
  changedRepos: GitRepoSummary[];
  quietRepos: GitRepoSummary[];
  anyChanged: boolean;
} {
  if (repos.length === 0) {
    return { activeRepo: null, changedRepos: [], quietRepos: [], anyChanged: false };
  }
  const activeKey = normalizeRepoKey(activeRepoRoot);
  const activeRepo =
    repos.find((r) => normalizeRepoKey(r.repoRoot) === activeKey) ?? repos[0];
  const resolvedActiveKey = normalizeRepoKey(activeRepo.repoRoot);

  const changedRepos: GitRepoSummary[] = [];
  const quietRepos: GitRepoSummary[] = [];
  let anyChanged = false;

  for (const repo of repos) {
    if (repo.changeCount > 0) anyChanged = true;
    if (normalizeRepoKey(repo.repoRoot) === resolvedActiveKey) continue;
    if (repo.changeCount > 0) {
      changedRepos.push(repo);
    } else {
      quietRepos.push(repo);
    }
  }

  return { activeRepo, changedRepos, quietRepos, anyChanged };
}
