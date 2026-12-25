//! Fast `.gitignore`-aware workspace file tree builder and lazy directory lister.

use std::cmp::Ordering;
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use ignore::{Match, WalkBuilder};
use serde::{Deserialize, Serialize};

use crate::error::{CodeError, Result};
use crate::path::{
    detect_language, resolve_safe_path, resolve_workspace_root, strip_windows_verbatim_prefix,
    to_relative_slash_path,
};

/// Configuration options for [`list_directory`] and [`build_file_tree`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct TreeOptions {
    /// Maximum directory recursion depth for [`build_file_tree`] (`None` = unlimited).
    pub max_depth: Option<usize>,
    /// When `true`, include entries ignored by `.gitignore` / `.ignore` (marked with `is_ignored: true`).
    pub include_ignored: bool,
    /// When `true`, include dotfiles/dotdirs such as `.github`, `.env`, `.gitignore`.
    pub include_hidden: bool,
    /// When `true`, include the `.git` metadata directory.
    pub include_git_dir: bool,
    /// When `true` alongside `include_ignored`, show ignored directories (like `target/`,
    /// `node_modules/`, `dist/`) as top-level expandable nodes without eagerly recursing
    /// into their contents until expanded.
    pub lazy_ignored_dirs: bool,
    /// Safety cap on total entries returned by [`build_file_tree`] (`None` = unlimited).
    pub max_entries: Option<usize>,
}

impl Default for TreeOptions {
    fn default() -> Self {
        Self {
            max_depth: Some(8),
            include_ignored: false,
            include_hidden: true,
            include_git_dir: false,
            lazy_ignored_dirs: false,
            max_entries: Some(20_000),
        }
    }
}

/// A single directory entry returned by lazy directory listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub language: Option<String>,
    pub is_ignored: bool,
    pub is_hidden: bool,
}

/// A hierarchical node inside a workspace file tree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileTreeNode {
    pub name: String,
    pub path: String,
    pub is_dir: bool,
    pub size_bytes: u64,
    pub language: Option<String>,
    pub is_ignored: bool,
    pub is_hidden: bool,
    pub has_children: bool,
    pub children: Vec<FileTreeNode>,
}

/// Default maximum number of files returned by [`list_workspace_files`].
pub const DEFAULT_MAX_FLAT_FILES: usize = 20_000;

/// A flat file descriptor returned by [`list_workspace_files`] for Quick Open & Diff pickers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FlatFileEntry {
    pub path: String,
    pub name: String,
    pub size: u64,
    pub language: String,
}

/// Full result returned by [`build_file_tree`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileTreeResult {
    pub root_name: String,
    pub root_path: String,
    pub total_entries: usize,
    pub truncated: bool,
    pub nodes: Vec<FileTreeNode>,
}

/// Lists direct children of a directory inside `workspace_root` lazily, respecting `.gitignore`.
///
/// Pass `relative_dir: None` (or `Some(Path::new(""))`) to list the workspace root itself.
pub fn list_directory(
    workspace_root: &Path,
    relative_dir: Option<&Path>,
    options: &TreeOptions,
) -> Result<Vec<FileEntry>> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let target_dir = match relative_dir {
        Some(rel) if !rel.as_os_str().is_empty() => resolve_safe_path(&canon_root, rel)?,
        _ => canon_root.clone(),
    };

    if !target_dir.is_dir() {
        return Err(CodeError::NotADirectory {
            path: target_dir.display().to_string(),
        });
    }

    let ignore_chain = IgnoreChain::for_directory(&canon_root, &target_dir);
    let read_dir = fs::read_dir(&target_dir).map_err(|e| CodeError::io_path(&target_dir, e))?;

    let mut entries = Vec::new();
    for item in read_dir {
        let entry = match item {
            Ok(e) => e,
            Err(_) => continue,
        };
        let entry_path = entry.path();
        let name = entry.file_name().to_string_lossy().into_owned();

        if name == ".git" && !options.include_git_dir {
            continue;
        }

        let is_hidden = name.starts_with('.');
        if is_hidden && !options.include_hidden {
            continue;
        }

        // Use symlink_metadata to avoid following symlinks outside the workspace.
        let metadata = match fs::symlink_metadata(&entry_path) {
            Ok(m) => m,
            Err(_) => continue,
        };

        let is_dir = metadata.is_dir();
        let size_bytes = if is_dir { 0 } else { metadata.len() };
        let is_ignored = ignore_chain.is_ignored(&entry_path, is_dir);

        if is_ignored && !options.include_ignored {
            continue;
        }

        let rel_path = to_relative_slash_path(&canon_root, &entry_path);
        let language = if is_dir {
            None
        } else {
            Some(detect_language(&entry_path))
        };

        entries.push(FileEntry {
            name,
            path: rel_path,
            is_dir,
            size_bytes,
            language,
            is_ignored,
            is_hidden,
        });
    }

    entries.sort_by(|a, b| compare_entries(a.is_dir, &a.name, b.is_dir, &b.name));
    Ok(entries)
}

/// Builds a `.gitignore`-aware hierarchical file tree rooted at `workspace_root`.
pub fn build_file_tree(workspace_root: &Path, options: &TreeOptions) -> Result<FileTreeResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let root_name = canon_root
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| strip_windows_verbatim_prefix(&canon_root));
    let root_path = strip_windows_verbatim_prefix(&canon_root);

    if options.max_depth == Some(0) {
        return Ok(FileTreeResult {
            root_name,
            root_path,
            total_entries: 0,
            truncated: false,
            nodes: Vec::new(),
        });
    }

    // Fast path when showing all ignored entries (target/, node_modules/, dist/, etc.)
    // without crawling tens of thousands of build/dependency files on initial load.
    // Compiles each `.gitignore`/`.ignore` ONCE per directory using an inherited matcher stack.
    if options.include_ignored && options.lazy_ignored_dirs {
        let mut total_entries = 0usize;
        let mut truncated = false;
        let mut matchers = build_root_matchers(&canon_root);
        let nodes = walk_tree_dir_lazy_ignored(
            &canon_root,
            &canon_root,
            1,
            options,
            &mut matchers,
            &mut total_entries,
            &mut truncated,
        );
        return Ok(FileTreeResult {
            root_name,
            root_path,
            total_entries,
            truncated,
            nodes,
        });
    }

    let include_git_dir = options.include_git_dir;
    let include_hidden = options.include_hidden;
    let include_ignored = options.include_ignored;
    let max_depth = options.max_depth;
    let max_entries = options.max_entries;

    let mut builder = WalkBuilder::new(&canon_root);
    builder
        .standard_filters(false)
        .hidden(!include_hidden)
        .git_ignore(!include_ignored)
        .git_exclude(!include_ignored)
        .ignore(!include_ignored)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .max_depth(max_depth)
        .sort_by_file_name(|a, b| {
            let a_lower = a.to_string_lossy().to_ascii_lowercase();
            let b_lower = b.to_string_lossy().to_ascii_lowercase();
            a_lower.cmp(&b_lower).then_with(|| a.cmp(b))
        })
        .filter_entry(move |entry| {
            if entry.depth() == 0 {
                return true;
            }
            let name = entry.file_name().to_string_lossy();
            include_git_dir || name != ".git"
        });

    let mut ignore_cache: HashMap<PathBuf, IgnoreChain> = HashMap::new();
    let mut children_by_parent: HashMap<PathBuf, Vec<FlatNode>> = HashMap::new();
    let mut total_entries = 0usize;
    let mut truncated = false;

    for result in builder.build() {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };

        if entry.depth() == 0 {
            continue;
        }

        if let Some(limit) = max_entries {
            if total_entries >= limit {
                truncated = true;
                break;
            }
        }

        let path = entry.path().to_path_buf();
        let parent = match path.parent() {
            Some(p) => p.to_path_buf(),
            None => continue,
        };

        let name = entry.file_name().to_string_lossy().into_owned();
        let is_hidden = name.starts_with('.');
        let file_type = entry.file_type();
        let is_dir = file_type.map(|ft| ft.is_dir()).unwrap_or(false);
        let size_bytes = if is_dir {
            0
        } else {
            entry.metadata().map(|m| m.len()).unwrap_or(0)
        };

        let is_ignored = if include_ignored {
            let chain = ignore_cache
                .entry(parent.clone())
                .or_insert_with(|| IgnoreChain::for_directory(&canon_root, &parent));
            chain.is_ignored(&path, is_dir)
        } else {
            false
        };

        let rel_path = to_relative_slash_path(&canon_root, &path);
        let language = if is_dir {
            None
        } else {
            Some(detect_language(&path))
        };

        let at_depth_limit = max_depth.is_some_and(|d| entry.depth() >= d);

        children_by_parent.entry(parent).or_default().push(FlatNode {
            abs_path: path,
            name,
            rel_path,
            is_dir,
            size_bytes,
            language,
            is_ignored,
            is_hidden,
            at_depth_limit,
        });
        total_entries += 1;
    }

    let nodes = assemble_nodes(&canon_root, &mut children_by_parent, options);

    Ok(FileTreeResult {
        root_name,
        root_path,
        total_entries,
        truncated,
        nodes,
    })
}

/// Lists workspace files as a flat sorted list respecting `.gitignore` up to `max_files`
/// (default [`DEFAULT_MAX_FLAT_FILES`] = 20,000), ideal for Quick Open and Diff file pickers.
pub fn list_workspace_files(
    workspace_root: &Path,
    max_files: Option<usize>,
    include_ignored: bool,
) -> Result<Vec<FlatFileEntry>> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let limit = max_files.unwrap_or(DEFAULT_MAX_FLAT_FILES);
    if limit == 0 {
        return Ok(Vec::new());
    }

    let mut builder = WalkBuilder::new(&canon_root);
    builder
        .standard_filters(false)
        .hidden(false)
        .git_ignore(!include_ignored)
        .git_exclude(!include_ignored)
        .ignore(!include_ignored)
        .parents(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(|entry| {
            if entry.depth() == 0 {
                return true;
            }
            entry.file_name().to_string_lossy() != ".git"
        });

    let mut files = Vec::new();
    for result in builder.build() {
        let entry = match result {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        let Some(ft) = entry.file_type() else {
            continue;
        };
        if !ft.is_file() {
            continue;
        }

        let path = entry.path();
        let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
        let rel_path = to_relative_slash_path(&canon_root, path);
        let name = entry.file_name().to_string_lossy().into_owned();
        let language = detect_language(path);

        files.push(FlatFileEntry {
            path: rel_path,
            name,
            size,
            language,
        });

        if files.len() >= limit {
            break;
        }
    }

    files.sort_by(|a, b| {
        a.path
            .to_ascii_lowercase()
            .cmp(&b.path.to_ascii_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });

    Ok(files)
}

struct FlatNode {
    abs_path: PathBuf,
    name: String,
    rel_path: String,
    is_dir: bool,
    size_bytes: u64,
    language: Option<String>,
    is_ignored: bool,
    is_hidden: bool,
    at_depth_limit: bool,
}

fn build_root_matchers(canon_root: &Path) -> Vec<Gitignore> {
    let mut matchers = Vec::new();
    let git_exclude = canon_root.join(".git").join("info").join("exclude");
    if git_exclude.is_file() {
        let mut builder = GitignoreBuilder::new(canon_root);
        let _ = builder.add(&git_exclude);
        if let Ok(gi) = builder.build() {
            matchers.push(gi);
        }
    }
    matchers
}

fn compile_dir_ignore(dir: &Path) -> Option<Gitignore> {
    let mut builder = GitignoreBuilder::new(dir);
    let mut added = false;
    for ignore_file in [".gitignore", ".ignore"] {
        let candidate = dir.join(ignore_file);
        if candidate.is_file() {
            let _ = builder.add(&candidate);
            added = true;
        }
    }
    if added {
        builder.build().ok()
    } else {
        None
    }
}

fn is_ignored_by_stack(matchers: &[Gitignore], path: &Path, is_dir: bool) -> bool {
    for matcher in matchers.iter().rev() {
        match matcher.matched(path, is_dir) {
            Match::Ignore(_) => return true,
            Match::Whitelist(_) => return false,
            Match::None => continue,
        }
    }
    false
}

fn walk_tree_dir_lazy_ignored(
    canon_root: &Path,
    dir: &Path,
    depth: usize,
    options: &TreeOptions,
    matchers: &mut Vec<Gitignore>,
    total_entries: &mut usize,
    truncated: &mut bool,
) -> Vec<FileTreeNode> {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return Vec::new();
    };

    // Compile `.gitignore`/`.ignore` for this directory ONCE and pop when returning.
    let pushed_dir_matcher = if let Some(gi) = compile_dir_ignore(dir) {
        matchers.push(gi);
        true
    } else {
        false
    };

    let mut raw: Vec<(PathBuf, String, bool, u64, bool, bool)> = Vec::new();
    for item in read_dir.flatten() {
        let name = item.file_name().to_string_lossy().into_owned();
        if name == ".git" && !options.include_git_dir {
            continue;
        }
        let is_hidden = name.starts_with('.');
        if is_hidden && !options.include_hidden {
            continue;
        }
        // Use DirEntry::file_type() directly — zero extra kernel syscall on Windows!
        let Ok(ft) = item.file_type() else {
            continue;
        };
        let is_dir = ft.is_dir();
        let entry_path = item.path();
        let size_bytes = if is_dir {
            0
        } else {
            item.metadata().map(|m| m.len()).unwrap_or(0)
        };
        let is_ignored = is_ignored_by_stack(matchers, &entry_path, is_dir);
        raw.push((entry_path, name, is_dir, size_bytes, is_ignored, is_hidden));
    }

    raw.sort_by(|a, b| compare_entries(a.2, &a.1, b.2, &b.1));

    let at_depth_limit = options.max_depth.is_some_and(|d| depth >= d);
    let mut nodes = Vec::with_capacity(raw.len());

    for (entry_path, name, is_dir, size_bytes, is_ignored, is_hidden) in raw {
        if let Some(limit) = options.max_entries {
            if *total_entries >= limit {
                *truncated = true;
                break;
            }
        }
        *total_entries += 1;

        let rel_path = to_relative_slash_path(canon_root, &entry_path);
        let language = if is_dir {
            None
        } else {
            Some(detect_language(&entry_path))
        };

        let (children, has_children) = if !is_dir {
            (Vec::new(), false)
        } else if is_ignored || at_depth_limit {
            // Surface ignored dirs (e.g. target/, node_modules/) immediately without eager crawl.
            (Vec::new(), dir_has_any_entry(&entry_path, options))
        } else {
            let sub = walk_tree_dir_lazy_ignored(
                canon_root,
                &entry_path,
                depth + 1,
                options,
                matchers,
                total_entries,
                truncated,
            );
            let has = !sub.is_empty();
            (sub, has)
        };

        nodes.push(FileTreeNode {
            name,
            path: rel_path,
            is_dir,
            size_bytes,
            language,
            is_ignored,
            is_hidden,
            has_children,
            children,
        });
    }

    if pushed_dir_matcher {
        matchers.pop();
    }

    nodes
}

fn assemble_nodes(
    parent_abs: &Path,
    children_by_parent: &mut HashMap<PathBuf, Vec<FlatNode>>,
    options: &TreeOptions,
) -> Vec<FileTreeNode> {
    let mut flat = match children_by_parent.remove(parent_abs) {
        Some(list) => list,
        None => return Vec::new(),
    };

    flat.sort_by(|a, b| compare_entries(a.is_dir, &a.name, b.is_dir, &b.name));

    flat.into_iter()
        .map(|node| {
            let children = if node.is_dir && !node.at_depth_limit {
                assemble_nodes(&node.abs_path, children_by_parent, options)
            } else {
                Vec::new()
            };

            let has_children = if !node.is_dir {
                false
            } else if !children.is_empty() {
                true
            } else if node.at_depth_limit {
                dir_has_any_entry(&node.abs_path, options)
            } else {
                false
            };

            FileTreeNode {
                name: node.name,
                path: node.rel_path,
                is_dir: node.is_dir,
                size_bytes: node.size_bytes,
                language: node.language,
                is_ignored: node.is_ignored,
                is_hidden: node.is_hidden,
                has_children,
                children,
            }
        })
        .collect()
}

fn dir_has_any_entry(dir: &Path, options: &TreeOptions) -> bool {
    let Ok(read_dir) = fs::read_dir(dir) else {
        return false;
    };
    for entry in read_dir.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if name == ".git" && !options.include_git_dir {
            continue;
        }
        if name.starts_with('.') && !options.include_hidden {
            continue;
        }
        return true;
    }
    false
}

fn compare_entries(a_dir: bool, a_name: &str, b_dir: bool, b_name: &str) -> Ordering {
    match (a_dir, b_dir) {
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        _ => a_name
            .to_ascii_lowercase()
            .cmp(&b_name.to_ascii_lowercase())
            .then_with(|| a_name.cmp(b_name)),
    }
}

/// Ordered stack of `ignore::gitignore::Gitignore` matchers scoped strictly within `canon_root`.
pub(crate) struct IgnoreChain {
    /// Stored from outermost (`canon_root`) to innermost (`target_dir`).
    matchers: Vec<Gitignore>,
}

impl IgnoreChain {
    pub(crate) fn for_directory(canon_root: &Path, target_dir: &Path) -> Self {
        let mut dirs = Vec::new();
        let mut cursor = Some(target_dir);
        while let Some(dir) = cursor {
            dirs.push(dir.to_path_buf());
            if dir == canon_root {
                break;
            }
            cursor = dir.parent();
        }
        dirs.reverse();

        let mut matchers = Vec::new();

        // Include `.git/info/exclude` at workspace root if present.
        let git_exclude = canon_root.join(".git").join("info").join("exclude");
        if git_exclude.is_file() {
            let mut builder = GitignoreBuilder::new(canon_root);
            let _ = builder.add(&git_exclude);
            if let Ok(gi) = builder.build() {
                matchers.push(gi);
            }
        }

        for dir in dirs {
            let mut builder = GitignoreBuilder::new(&dir);
            let mut added_any = false;
            for ignore_file in [".gitignore", ".ignore"] {
                let candidate = dir.join(ignore_file);
                if candidate.is_file() {
                    let _ = builder.add(&candidate);
                    added_any = true;
                }
            }
            if added_any {
                if let Ok(gi) = builder.build() {
                    matchers.push(gi);
                }
            }
        }

        Self { matchers }
    }

    pub(crate) fn is_ignored(&self, path: &Path, is_dir: bool) -> bool {
        // Evaluate innermost ignore rules first so nested negations override parent rules.
        for matcher in self.matchers.iter().rev() {
            match matcher.matched_path_or_any_parents(path, is_dir) {
                Match::Ignore(_) => return true,
                Match::Whitelist(_) => return false,
                Match::None => continue,
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    #[test]
    fn lazy_ignored_dirs_surfaces_target_without_eager_recursion() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("riffwave-tree-lazy-{nanos}"));
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("target/debug")).unwrap();
        fs::write(root.join(".gitignore"), "target/\n*.log\n").unwrap();
        fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
        fs::write(root.join("target/debug/app.bin"), "bin").unwrap();
        fs::write(root.join("dev.log"), "log").unwrap();

        let tree = build_file_tree(
            &root,
            &TreeOptions {
                include_ignored: true,
                lazy_ignored_dirs: true,
                ..TreeOptions::default()
            },
        )
        .expect("lazy ignored tree");

        let target = tree
            .nodes
            .iter()
            .find(|n| n.name == "target")
            .expect("target directory should be visible");
        assert!(target.is_ignored);
        assert!(target.has_children);
        assert!(target.children.is_empty());

        let log_file = tree
            .nodes
            .iter()
            .find(|n| n.name == "dev.log")
            .expect("ignored log file should be visible");
        assert!(log_file.is_ignored);

        let src = tree
            .nodes
            .iter()
            .find(|n| n.name == "src")
            .expect("src should be visible");
        assert!(!src.is_ignored);
        assert!(src.children.iter().any(|n| n.name == "main.rs"));

        let listed_target = list_directory(
            &root,
            Some(Path::new("target")),
            &TreeOptions {
                include_ignored: true,
                ..TreeOptions::default()
            },
        )
        .expect("list target directory");
        assert!(listed_target.iter().any(|e| e.name == "debug" && e.is_ignored));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn lazy_ignored_dirs_handles_nested_gitignore_and_negation() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("riffwave-tree-nested-{nanos}"));
        fs::create_dir_all(root.join("sub")).unwrap();
        fs::write(root.join(".gitignore"), "*.log\n").unwrap();
        fs::write(root.join("sub/.gitignore"), "!keep.log\n*.tmp\n").unwrap();
        fs::write(root.join("sub/keep.log"), "keep").unwrap();
        fs::write(root.join("sub/drop.log"), "drop").unwrap();
        fs::write(root.join("sub/cache.tmp"), "tmp").unwrap();

        let tree = build_file_tree(
            &root,
            &TreeOptions {
                include_ignored: true,
                lazy_ignored_dirs: true,
                ..TreeOptions::default()
            },
        )
        .expect("nested lazy ignored tree");

        let sub = tree.nodes.iter().find(|n| n.name == "sub").expect("sub dir");
        assert!(!sub.is_ignored);
        let keep = sub.children.iter().find(|n| n.name == "keep.log").expect("keep.log");
        assert!(!keep.is_ignored);
        let drop = sub.children.iter().find(|n| n.name == "drop.log").expect("drop.log");
        assert!(drop.is_ignored);
        let tmp = sub.children.iter().find(|n| n.name == "cache.tmp").expect("cache.tmp");
        assert!(tmp.is_ignored);

        let _ = fs::remove_dir_all(&root);
    }
}
