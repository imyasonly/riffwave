//! Safe workspace-confined file system operations: create, mkdir, rename, and delete.

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{CodeError, Result};
use crate::path::{
    resolve_confined_internal, resolve_safe_path, resolve_safe_write_path, resolve_workspace_root,
    strip_windows_verbatim_prefix, to_relative_slash_path,
};

/// Result of creating or deleting a workspace file or directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsOpResult {
    pub path: String,
    pub is_dir: bool,
}

/// Result of renaming or moving a workspace file or directory.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsRenameResult {
    pub old_path: String,
    pub new_path: String,
    pub is_dir: bool,
}

/// Creates a new regular file strictly inside `workspace_root` with optional initial content.
///
/// Missing parent directories within the workspace are created automatically.
/// Fails with [`CodeError::AlreadyExists`] if the target already exists (no overwrite race).
pub fn create_file(
    workspace_root: &Path,
    relative_path: &Path,
    content: &str,
) -> Result<FsOpResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let target = resolve_safe_write_path(&canon_root, relative_path)?;

    if target == canon_root {
        return Err(CodeError::InvalidPath {
            path: relative_path.display().to_string(),
            reason: "cannot create a file at the workspace root path".to_string(),
        });
    }

    if target.symlink_metadata().is_ok() {
        return Err(CodeError::AlreadyExists {
            path: to_relative_slash_path(&canon_root, &target),
        });
    }

    let parent = target.parent().ok_or_else(|| CodeError::InvalidPath {
        path: relative_path.display().to_string(),
        reason: "target file has no parent directory".to_string(),
    })?;

    if !parent.exists() {
        fs::create_dir_all(parent).map_err(|e| CodeError::io_path(parent, e))?;
    }

    let canon_parent = fs::canonicalize(parent).map_err(|e| CodeError::io_path(parent, e))?;
    if !canon_parent.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: relative_path.display().to_string(),
        });
    }

    let file_name = target.file_name().ok_or_else(|| CodeError::InvalidPath {
        path: relative_path.display().to_string(),
        reason: "target path has no file name".to_string(),
    })?;
    let final_target = canon_parent.join(file_name);

    let mut file = match OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&final_target)
    {
        Ok(f) => f,
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
            return Err(CodeError::AlreadyExists {
                path: to_relative_slash_path(&canon_root, &final_target),
            });
        }
        Err(err) => return Err(CodeError::io_path(&final_target, err)),
    };

    if !content.is_empty() {
        if let Err(err) = file.write_all(content.as_bytes()).and_then(|_| file.sync_all()) {
            drop(file);
            let _ = fs::remove_file(&final_target);
            return Err(CodeError::io_path(&final_target, err));
        }
    }

    Ok(FsOpResult {
        path: to_relative_slash_path(&canon_root, &final_target),
        is_dir: false,
    })
}

/// Creates a new directory (including missing parent directories) strictly inside `workspace_root`.
///
/// Fails with [`CodeError::AlreadyExists`] if the path already exists.
pub fn create_dir(workspace_root: &Path, relative_path: &Path) -> Result<FsOpResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let target = resolve_safe_write_path(&canon_root, relative_path)?;

    if target == canon_root {
        return Err(CodeError::InvalidPath {
            path: relative_path.display().to_string(),
            reason: "workspace root directory already exists".to_string(),
        });
    }

    if target.symlink_metadata().is_ok() {
        return Err(CodeError::AlreadyExists {
            path: to_relative_slash_path(&canon_root, &target),
        });
    }

    fs::create_dir_all(&target).map_err(|e| CodeError::io_path(&target, e))?;

    let canon_target = fs::canonicalize(&target).map_err(|e| CodeError::io_path(&target, e))?;
    if !canon_target.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: relative_path.display().to_string(),
        });
    }

    Ok(FsOpResult {
        path: to_relative_slash_path(&canon_root, &canon_target),
        is_dir: true,
    })
}

/// Renames or moves a file or directory strictly inside `workspace_root`.
///
/// Rejects moving the workspace root itself, moving a directory into its own descendant,
/// escaping the workspace, or overwriting an existing distinct entry.
pub fn rename_path(
    workspace_root: &Path,
    old_relative_path: &Path,
    new_relative_path: &Path,
) -> Result<FsRenameResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let old_abs = resolve_safe_path(&canon_root, old_relative_path)?;

    if old_abs == canon_root {
        return Err(CodeError::InvalidPath {
            path: old_relative_path.display().to_string(),
            reason: "cannot rename the workspace root directory".to_string(),
        });
    }

    let new_confined = resolve_confined_internal(&canon_root, new_relative_path)?;
    if new_confined == canon_root {
        return Err(CodeError::InvalidPath {
            path: new_relative_path.display().to_string(),
            reason: "cannot rename onto the workspace root directory".to_string(),
        });
    }

    let is_dir = fs::symlink_metadata(&old_abs)
        .map_err(|e| CodeError::io_path(&old_abs, e))?
        .is_dir();

    let old_rel = to_relative_slash_path(&canon_root, &old_abs);
    let new_parent = new_confined.parent().ok_or_else(|| CodeError::InvalidPath {
        path: new_relative_path.display().to_string(),
        reason: "destination path has no parent directory".to_string(),
    })?;

    if !new_parent.exists() {
        fs::create_dir_all(new_parent).map_err(|e| CodeError::io_path(new_parent, e))?;
    }

    let canon_new_parent =
        fs::canonicalize(new_parent).map_err(|e| CodeError::io_path(new_parent, e))?;
    if !canon_new_parent.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: new_relative_path.display().to_string(),
        });
    }

    let new_file_name = new_confined
        .file_name()
        .ok_or_else(|| CodeError::InvalidPath {
            path: new_relative_path.display().to_string(),
            reason: "destination path has no file name".to_string(),
        })?;
    let new_abs = canon_new_parent.join(new_file_name);

    // Reject moving a directory into one of its own subdirectories.
    if is_dir && new_abs.starts_with(&old_abs) && new_abs != old_abs {
        return Err(CodeError::InvalidPath {
            path: new_relative_path.display().to_string(),
            reason: "cannot move a directory into its own descendant".to_string(),
        });
    }

    let new_rel = to_relative_slash_path(&canon_root, &new_abs);
    if old_rel == new_rel {
        return Ok(FsRenameResult {
            old_path: old_rel,
            new_path: new_rel,
            is_dir,
        });
    }

    let is_case_only_rename = is_case_only_same_entry(&old_abs, &new_abs);
    if !is_case_only_rename && new_abs.symlink_metadata().is_ok() {
        return Err(CodeError::AlreadyExists { path: new_rel });
    }

    fs::rename(&old_abs, &new_abs).map_err(|e| CodeError::io_path(&new_abs, e))?;

    Ok(FsRenameResult {
        old_path: old_rel,
        new_path: new_rel,
        is_dir,
    })
}

/// Copies a file or directory strictly inside `workspace_root`.
///
/// If the destination already exists, automatically picks a sibling copy suffix
/// (`foo copy.rs`, `foo copy 2.rs`, etc.) so copying never clobbers existing files.
/// Rejects copying the workspace root or copying a directory into its own descendant.
pub fn copy_path(
    workspace_root: &Path,
    src_relative_path: &Path,
    dest_relative_path: &Path,
) -> Result<FsOpResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let src_abs = resolve_safe_path(&canon_root, src_relative_path)?;

    if src_abs == canon_root {
        return Err(CodeError::InvalidPath {
            path: src_relative_path.display().to_string(),
            reason: "cannot copy the workspace root directory".to_string(),
        });
    }

    let src_meta = fs::symlink_metadata(&src_abs).map_err(|e| CodeError::io_path(&src_abs, e))?;
    let is_dir = src_meta.is_dir();

    let dest_confined = resolve_confined_internal(&canon_root, dest_relative_path)?;
    if dest_confined == canon_root {
        return Err(CodeError::InvalidPath {
            path: dest_relative_path.display().to_string(),
            reason: "cannot copy onto the workspace root directory".to_string(),
        });
    }

    let dest_parent = dest_confined.parent().ok_or_else(|| CodeError::InvalidPath {
        path: dest_relative_path.display().to_string(),
        reason: "destination path has no parent directory".to_string(),
    })?;
    if !dest_parent.exists() {
        fs::create_dir_all(dest_parent).map_err(|e| CodeError::io_path(dest_parent, e))?;
    }
    let canon_dest_parent =
        fs::canonicalize(dest_parent).map_err(|e| CodeError::io_path(dest_parent, e))?;
    if !canon_dest_parent.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: dest_relative_path.display().to_string(),
        });
    }

    let base_name = dest_confined
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| CodeError::InvalidPath {
            path: dest_relative_path.display().to_string(),
            reason: "destination path has no valid file name".to_string(),
        })?;

    let final_dest = resolve_non_colliding_copy_target(&canon_dest_parent, base_name, is_dir)?;

    if is_dir && final_dest.starts_with(&src_abs) {
        return Err(CodeError::InvalidPath {
            path: dest_relative_path.display().to_string(),
            reason: "cannot copy a directory into its own descendant".to_string(),
        });
    }

    if is_dir {
        copy_dir_recursive(&src_abs, &final_dest, 0)?;
    } else {
        fs::copy(&src_abs, &final_dest).map_err(|e| CodeError::io_path(&final_dest, e))?;
    }

    Ok(FsOpResult {
        path: to_relative_slash_path(&canon_root, &final_dest),
        is_dir,
    })
}

fn resolve_non_colliding_copy_target(
    parent: &Path,
    base_name: &str,
    is_dir: bool,
) -> Result<std::path::PathBuf> {
    let direct = parent.join(base_name);
    if direct.symlink_metadata().is_err() {
        return Ok(direct);
    }

    let (stem, ext) = if !is_dir {
        match base_name.rfind('.') {
            Some(idx) if idx > 0 => (&base_name[..idx], &base_name[idx..]),
            _ => (base_name, ""),
        }
    } else {
        (base_name, "")
    };

    for idx in 1..=500usize {
        let candidate_name = if idx == 1 {
            format!("{stem} copy{ext}")
        } else {
            format!("{stem} copy {idx}{ext}")
        };
        let cand = parent.join(&candidate_name);
        if cand.symlink_metadata().is_err() {
            return Ok(cand);
        }
    }
    Err(CodeError::AlreadyExists {
        path: base_name.to_string(),
    })
}

fn copy_dir_recursive(src: &Path, dst: &Path, depth: usize) -> Result<()> {
    if depth > 64 {
        return Err(CodeError::InvalidPath {
            path: src.display().to_string(),
            reason: "directory nesting depth limit exceeded while copying".to_string(),
        });
    }
    fs::create_dir_all(dst).map_err(|e| CodeError::io_path(dst, e))?;
    for entry in fs::read_dir(src).map_err(|e| CodeError::io_path(src, e))? {
        let entry = entry.map_err(|e| CodeError::io_path(src, e))?;
        let file_type = entry
            .file_type()
            .map_err(|e| CodeError::io_path(&entry.path(), e))?;
        if file_type.is_symlink() {
            continue;
        }
        let target = dst.join(entry.file_name());
        if file_type.is_dir() {
            copy_dir_recursive(&entry.path(), &target, depth + 1)?;
        } else if file_type.is_file() {
            fs::copy(entry.path(), &target).map_err(|e| CodeError::io_path(&target, e))?;
        }
    }
    Ok(())
}

/// Deletes a file, symlink, or directory strictly inside `workspace_root`.
///
/// Always rejects deleting the workspace root itself or paths escaping the workspace.
pub fn delete_path(workspace_root: &Path, relative_path: &Path) -> Result<FsOpResult> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let confined = resolve_confined_internal(&canon_root, relative_path)?;

    if confined == canon_root {
        return Err(CodeError::CannotDeleteRoot {
            path: strip_windows_verbatim_prefix(&canon_root),
        });
    }

    let meta = match fs::symlink_metadata(&confined) {
        Ok(m) => m,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Err(CodeError::NotFound {
                path: relative_path.display().to_string(),
            });
        }
        Err(err) => return Err(CodeError::io_path(&confined, err)),
    };

    let rel = to_relative_slash_path(&canon_root, &confined);
    let file_type = meta.file_type();

    // If it's a symlink, remove only the link itself instead of recursing into its target.
    if file_type.is_symlink() {
        fs::remove_file(&confined).map_err(|e| CodeError::io_path(&confined, e))?;
        return Ok(FsOpResult {
            path: rel,
            is_dir: false,
        });
    }

    let canon_target = fs::canonicalize(&confined).map_err(|e| CodeError::io_path(&confined, e))?;
    if !canon_target.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: relative_path.display().to_string(),
        });
    }
    if canon_target == canon_root {
        return Err(CodeError::CannotDeleteRoot {
            path: strip_windows_verbatim_prefix(&canon_root),
        });
    }

    if file_type.is_dir() {
        fs::remove_dir_all(&canon_target).map_err(|e| CodeError::io_path(&canon_target, e))?;
        Ok(FsOpResult {
            path: to_relative_slash_path(&canon_root, &canon_target),
            is_dir: true,
        })
    } else {
        fs::remove_file(&canon_target).map_err(|e| CodeError::io_path(&canon_target, e))?;
        Ok(FsOpResult {
            path: to_relative_slash_path(&canon_root, &canon_target),
            is_dir: false,
        })
    }
}

fn is_case_only_same_entry(old_abs: &Path, new_abs: &Path) -> bool {
    if !cfg!(windows) {
        return false;
    }
    let Some(old_parent) = old_abs.parent() else {
        return false;
    };
    let Some(new_parent) = new_abs.parent() else {
        return false;
    };
    if old_parent != new_parent {
        return false;
    }
    match (
        old_abs.file_name().and_then(|n| n.to_str()),
        new_abs.file_name().and_then(|n| n.to_str()),
    ) {
        (Some(a), Some(b)) => a != b && a.eq_ignore_ascii_case(b),
        _ => false,
    }
}
