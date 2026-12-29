//! Pure-filesystem Git repository discovery for workspaces containing
//! single, sibling, nested, submodule, or worktree repositories.

use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Component, Path, PathBuf};

/// Maximum number of filesystem directory entries visited during BFS scan.
pub const SCAN_BUDGET: usize = 32_768;

/// Default recursion depth below `workspace_dir` when scanning child folders.
pub const DEFAULT_SCAN_MAX_DEPTH: usize = 3;

const SKIP_DIR_NAMES: &[&str] = &[
    "node_modules",
    "target",
    "dist",
    "build",
    "out",
    "vendor",
    "__pycache__",
    "venv",
    "bin",
    "obj",
    "pkg",
    "coverage",
    "Pods",
    "DerivedData",
];

/// A discovered Git repository relative to an opened workspace folder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredRepo {
    pub root: PathBuf,
    pub name: String,
    pub rel_path: String,
    pub is_root: bool,
}

/// Returns true when `dir` is a Git repository root:
/// - `dir/.git` is a regular file (worktree or submodule), OR
/// - `dir/.git` is a directory containing a `HEAD` file.
pub fn is_git_repo_root(dir: &Path) -> bool {
    let git_entry = dir.join(".git");
    let Ok(meta) = fs::symlink_metadata(&git_entry) else {
        return false;
    };
    if meta.is_file() {
        return true;
    }
    if meta.is_dir() {
        return git_entry.join("HEAD").is_file();
    }
    false
}

/// Normalizes a path by stripping Windows verbatim prefix `\\?\`, resolving `.`
/// and `..` lexically when possible, and removing trailing slashes.
pub fn normalize_repo_path(path: &Path) -> PathBuf {
    let raw = path.to_string_lossy();
    let stripped = strip_verbatim_prefix(&raw);
    let candidate = Path::new(stripped);

    let mut out = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if !out.pop() {
                    out.push(comp.as_os_str());
                }
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn strip_verbatim_prefix(s: &str) -> &str {
    if let Some(rest) = s.strip_prefix(r"\\?\UNC\") {
        return rest;
    }
    if let Some(rest) = s.strip_prefix(r"\\?\") {
        return rest;
    }
    s
}

/// Canonical deduplication key: forward slashes, no trailing slash (except root),
/// and lowercase on Windows for drive-letter / case-insensitive NTFS parity.
pub fn repo_dedup_key(path: &Path) -> String {
    let normalized = normalize_repo_path(path);
    let mut s = normalized.to_string_lossy().replace('\\', "/");
    while s.len() > 1 && s.ends_with('/') {
        // Keep `C:/` intact if someone passes a drive root.
        if s.len() == 3 && s.as_bytes()[1] == b':' {
            break;
        }
        s.pop();
    }
    #[cfg(windows)]
    {
        s = s.to_lowercase();
    }
    s
}

fn to_slash_string(path: &Path) -> String {
    normalize_repo_path(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn basename_of(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| to_slash_string(path))
}

fn should_skip_dir(name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    SKIP_DIR_NAMES.iter().any(|skip| skip == &name)
}

fn compute_rel_path(workspace_norm: &Path, repo_norm: &Path) -> Option<String> {
    let ws_key = repo_dedup_key(workspace_norm);
    let repo_key = repo_dedup_key(repo_norm);
    if ws_key == repo_key {
        return Some(String::new());
    }
    if let Ok(rel) = repo_norm.strip_prefix(workspace_norm) {
        let s = rel.to_string_lossy().replace('\\', "/");
        return Some(s.trim_matches('/').to_string());
    }
    // Windows case-insensitive prefix fallback using path components so Unicode
    // length-changing lowercasing (e.g. `İ` -> `i\u{307}`) never breaks UTF-8 slicing.
    let ws_str = to_slash_string(workspace_norm);
    let repo_str = to_slash_string(repo_norm);
    let ws_segs: Vec<&str> = ws_str.split('/').filter(|s| !s.is_empty()).collect();
    let repo_segs: Vec<&str> = repo_str.split('/').filter(|s| !s.is_empty()).collect();
    if repo_segs.len() >= ws_segs.len()
        && ws_segs
            .iter()
            .zip(repo_segs.iter())
            .all(|(w, r)| w.to_lowercase() == r.to_lowercase())
    {
        return Some(repo_segs[ws_segs.len()..].join("/"));
    }
    None
}

fn fallback_outside_label(path: &Path) -> String {
    let base = basename_of(path);
    if let Some(parent) = path.parent().and_then(|p| p.file_name()) {
        let p = parent.to_string_lossy();
        if !p.is_empty() {
            return format!("{p}/{base}");
        }
    }
    base
}

/// Walks upward from `path` (starting at its parent when `path` is a file) and
/// returns the first enclosing Git repository root, if any.
pub fn find_enclosing_repo_root(path: &Path) -> Option<PathBuf> {
    let start = if path.is_file() {
        path.parent()?
    } else {
        path
    };
    for ancestor in start.ancestors() {
        if is_git_repo_root(ancestor) {
            return Some(normalize_repo_path(ancestor));
        }
    }
    None
}

/// Natural-ish lowercase sort key comparing relative paths deterministically.
fn sort_key(rel: &str) -> String {
    rel.to_lowercase()
}

/// Discovers Git repositories inside `workspace_dir` (and any enclosing root),
/// plus user-specified `extra_paths`, excluding `ignored_paths`.
pub fn discover_repositories(
    workspace_dir: &Path,
    max_depth: usize,
    extra_paths: &[PathBuf],
    ignored_paths: &[PathBuf],
) -> Vec<DiscoveredRepo> {
    let workspace_norm = normalize_repo_path(workspace_dir);
    let ignored: HashSet<String> = ignored_paths
        .iter()
        .map(|p| repo_dedup_key(p))
        .collect();

    let mut seen: HashSet<String> = HashSet::new();
    let mut results: Vec<DiscoveredRepo> = Vec::new();

    // 1. Check enclosing repo root first (marks workspace-or-parent repo as is_root).
    if workspace_norm.exists() {
        if let Some(root) = find_enclosing_repo_root(&workspace_norm) {
            let key = repo_dedup_key(&root);
            if seen.insert(key.clone()) && !ignored.contains(&key) {
                let rel_path = compute_rel_path(&workspace_norm, &root).unwrap_or_default();
                let name = basename_of(&root);
                results.push(DiscoveredRepo {
                    root,
                    name,
                    rel_path,
                    is_root: true,
                });
            }
        }
    }

    // 2. BFS downward across child directories, descending even inside discovered
    //    repos so nested repos / submodules are always found.
    let mut children: Vec<DiscoveredRepo> = Vec::new();
    if workspace_norm.is_dir() && max_depth > 0 {
        let mut queue: VecDeque<(PathBuf, usize)> = VecDeque::new();
        queue.push_back((workspace_norm.clone(), 0));
        let mut visited_entries: usize = 0;

        'bfs: while let Some((dir, depth)) = queue.pop_front() {
            if depth >= max_depth {
                continue;
            }
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.flatten() {
                visited_entries += 1;
                if visited_entries > SCAN_BUDGET {
                    break 'bfs;
                }
                let Ok(file_type) = entry.file_type() else {
                    continue;
                };
                // Never follow symlinks to avoid cycles and escaping the workspace.
                if !file_type.is_dir() {
                    continue;
                }
                let name_os = entry.file_name();
                let name = name_os.to_string_lossy();
                if should_skip_dir(&name) {
                    continue;
                }
                let child_path = normalize_repo_path(&entry.path());
                if is_git_repo_root(&child_path) {
                    let key = repo_dedup_key(&child_path);
                    if seen.insert(key.clone()) && !ignored.contains(&key) {
                        let rel_path =
                            compute_rel_path(&workspace_norm, &child_path).unwrap_or_default();
                        let display_name = basename_of(&child_path);
                        children.push(DiscoveredRepo {
                            root: child_path.clone(),
                            name: display_name,
                            rel_path,
                            is_root: false,
                        });
                    }
                }
                if depth + 1 < max_depth {
                    queue.push_back((child_path, depth + 1));
                }
            }
        }
    }

    children.sort_by_key(|a| sort_key(&a.rel_path));
    results.extend(children);

    // 3. Append user-added extra repository paths (validated through enclosing root).
    let mut extras: Vec<DiscoveredRepo> = Vec::new();
    for raw_extra in extra_paths {
        if !raw_extra.exists() {
            continue;
        }
        let Some(root) = find_enclosing_repo_root(raw_extra) else {
            continue;
        };
        let key = repo_dedup_key(&root);
        if !seen.insert(key.clone()) || ignored.contains(&key) {
            continue;
        }
        let rel_path = compute_rel_path(&workspace_norm, &root)
            .unwrap_or_else(|| to_slash_string(&root));
        let display_name = basename_of(&root);
        let is_root = repo_dedup_key(&root) == repo_dedup_key(&workspace_norm);
        extras.push(DiscoveredRepo {
            root,
            name: display_name,
            rel_path,
            is_root,
        });
    }
    extras.sort_by_key(|a| sort_key(&a.rel_path));
    results.extend(extras);

    // 4. Disambiguate duplicate basenames with rel_path (or parent/basename if outside).
    let mut name_counts: std::collections::HashMap<String, usize> =
        std::collections::HashMap::new();
    for repo in &results {
        *name_counts.entry(repo.name.to_lowercase()).or_insert(0) += 1;
    }
    for repo in &mut results {
        if name_counts.get(&repo.name.to_lowercase()).copied().unwrap_or(0) > 1 {
            if !repo.rel_path.is_empty() {
                if Path::new(&repo.rel_path).is_absolute()
                    || repo.rel_path.contains(':')
                {
                    repo.name = fallback_outside_label(&repo.root);
                } else {
                    repo.name = repo.rel_path.clone();
                }
            } else {
                repo.name = fallback_outside_label(&repo.root);
            }
        }
    }

    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn make_git_dir(dir: &Path) {
        let git = dir.join(".git");
        fs::create_dir_all(&git).unwrap();
        fs::write(git.join("HEAD"), "ref: refs/heads/main\n").unwrap();
    }

    fn make_git_file(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        fs::write(dir.join(".git"), "gitdir: ../real/.git/worktrees/wt\n").unwrap();
    }

    #[test]
    fn detects_multiple_sibling_repos_without_root_git() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        make_git_dir(&ws.join("alpha"));
        make_git_dir(&ws.join("group").join("beta"));

        let repos = discover_repositories(ws, 3, &[], &[]);
        let rels: Vec<&str> = repos.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["alpha", "group/beta"]);
        assert!(repos.iter().all(|r| !r.is_root));
    }

    #[test]
    fn detects_nested_repo_inside_root_repo() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        make_git_dir(ws);
        make_git_dir(&ws.join("packages").join("sub"));

        let repos = discover_repositories(ws, 3, &[], &[]);
        assert_eq!(repos.len(), 2);
        assert!(repos[0].is_root);
        assert_eq!(repos[0].rel_path, "");
        assert!(!repos[1].is_root);
        assert_eq!(repos[1].rel_path, "packages/sub");
    }

    #[test]
    fn accepts_git_file_and_rejects_incomplete_git_dir() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        make_git_file(&ws.join("worktree"));
        // `.git` dir missing HEAD should be ignored.
        fs::create_dir_all(ws.join("broken").join(".git")).unwrap();

        let repos = discover_repositories(ws, 3, &[], &[]);
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].rel_path, "worktree");
    }

    #[test]
    fn skips_ignored_build_and_hidden_directories() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        make_git_dir(&ws.join("node_modules").join("dep"));
        make_git_dir(&ws.join("target").join("cache"));
        make_git_dir(&ws.join(".hidden").join("repo"));
        make_git_dir(&ws.join("real"));

        let repos = discover_repositories(ws, 3, &[], &[]);
        let rels: Vec<&str> = repos.iter().map(|r| r.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["real"]);
    }

    #[test]
    fn applies_extra_paths_and_ignored_paths() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path().join("ws");
        let outside = tmp.path().join("outside-repo");
        let skipped = ws.join("skip-me");
        let kept = ws.join("keep-me");
        make_git_dir(&outside);
        make_git_dir(&skipped);
        make_git_dir(&kept);

        let repos = discover_repositories(
            &ws,
            3,
            &[outside.join("nested").join("file.txt")],
            &[skipped],
        );
        // `outside/nested/file.txt` doesn't exist, test with existing directory.
        assert_eq!(repos.len(), 1);
        assert_eq!(repos[0].rel_path, "keep-me");

        let sub = outside.join("src");
        fs::create_dir_all(&sub).unwrap();
        let repos = discover_repositories(&ws, 3, &[sub], &[ws.join("skip-me")]);
        assert_eq!(repos.len(), 2);
        let names: Vec<&str> = repos.iter().map(|r| r.name.as_str()).collect();
        assert!(names.contains(&"keep-me"));
        assert!(names.contains(&"outside-repo"));
    }

    #[test]
    fn disambiguates_duplicate_basenames() {
        let tmp = TempDir::new().unwrap();
        let ws = tmp.path();
        make_git_dir(&ws.join("team-a").join("api"));
        make_git_dir(&ws.join("team-b").join("api"));

        let repos = discover_repositories(ws, 3, &[], &[]);
        assert_eq!(repos.len(), 2);
        let names: Vec<&str> = repos.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, vec!["team-a/api", "team-b/api"]);
    }

    #[test]
    fn compute_rel_path_handles_unicode_case_length_changes_without_panicking() {
        // `İ` (2B) -> `i\u{307}` (3B) and `K` (3B) -> `k` (1B) change UTF-8 byte length on lowercase.
        let ws = Path::new("C:/İstanbul/Kelvin/Work");
        let repo = Path::new("C:/i\u{307}stanbul/kelvin/work/packages/中文目录");
        let rel = compute_rel_path(ws, repo);
        #[cfg(windows)]
        assert_eq!(rel.as_deref(), Some("packages/中文目录"));
        #[cfg(not(windows))]
        let _ = rel;

        // Exact matching Unicode case with mixed ASCII case never panics.
        let ws2 = Path::new("C:/İstanbul/RepoRoot");
        let repo2 = Path::new("C:/İstanbul/reporoot/services/api");
        assert_eq!(
            compute_rel_path(ws2, repo2).as_deref(),
            Some("services/api")
        );
    }
}
