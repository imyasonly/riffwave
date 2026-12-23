//! Path confinement, cross-platform normalization, and language detection.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{CodeError, Result};

/// Canonicalizes and validates that `workspace_root` exists and is a directory.
pub fn resolve_workspace_root(workspace_root: &Path) -> Result<PathBuf> {
    let canonical = fs::canonicalize(workspace_root).map_err(|_| CodeError::InvalidWorkspaceRoot {
        path: workspace_root.display().to_string(),
    })?;
    if !canonical.is_dir() {
        return Err(CodeError::InvalidWorkspaceRoot {
            path: workspace_root.display().to_string(),
        });
    }
    Ok(canonical)
}

/// Resolves an existing path strictly inside `workspace_root`.
///
/// Rejects path traversal (`..`), out-of-workspace absolute paths, and symlinks pointing
/// outside the workspace root before checking existence (avoiding existence-oracle leaks).
pub fn resolve_safe_path(workspace_root: &Path, target: &Path) -> Result<PathBuf> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    let confined = resolve_confined_internal(&canon_root, target)?;

    if !confined.exists() {
        return Err(CodeError::NotFound {
            path: target.display().to_string(),
        });
    }

    let canon_target = fs::canonicalize(&confined).map_err(|e| CodeError::io_path(&confined, e))?;
    if !canon_target.starts_with(&canon_root) {
        return Err(CodeError::PathOutsideWorkspace {
            workspace: strip_windows_verbatim_prefix(&canon_root),
            path: target.display().to_string(),
        });
    }

    Ok(canon_target)
}

/// Resolves a target path for writing (the file and/or intermediate subdirectories may not
/// exist yet) while guaranteeing the final path and every existing ancestor/symlink stay
/// strictly inside `workspace_root`.
pub fn resolve_safe_write_path(workspace_root: &Path, target: &Path) -> Result<PathBuf> {
    let canon_root = resolve_workspace_root(workspace_root)?;
    resolve_confined_internal(&canon_root, target)
}

/// Internal component-by-component resolver against an already canonicalized workspace root.
pub(crate) fn resolve_confined_internal(canon_root: &Path, target: &Path) -> Result<PathBuf> {
    let target_str = target.to_string_lossy();
    if target_str.contains('\0') {
        return Err(CodeError::InvalidPath {
            path: target_str.into_owned(),
            reason: "path must not contain NUL bytes".to_string(),
        });
    }

    let outside_err = || CodeError::PathOutsideWorkspace {
        workspace: strip_windows_verbatim_prefix(canon_root),
        path: target.display().to_string(),
    };

    if target.as_os_str().is_empty() {
        return Ok(canon_root.to_path_buf());
    }

    if target.is_absolute() {
        let mut cur = PathBuf::new();
        for comp in target.components() {
            match comp {
                Component::Prefix(prefix) => cur.push(prefix.as_os_str()),
                Component::RootDir => {
                    cur.push(comp.as_os_str());
                    if cur.symlink_metadata().is_ok() {
                        if let Ok(canon) = fs::canonicalize(&cur) {
                            cur = canon;
                        }
                    }
                }
                Component::CurDir => {}
                Component::ParentDir => {
                    if cur.symlink_metadata().is_ok() {
                        cur = fs::canonicalize(&cur).map_err(|_| outside_err())?;
                    }
                    if !cur.pop() {
                        return Err(outside_err());
                    }
                }
                Component::Normal(seg) => {
                    cur.push(seg);
                    if cur.symlink_metadata().is_ok() {
                        // Canonicalize every existing segment (resolves symlinks AND normalizes
                        // Windows case + verbatim prefix so `starts_with` matches `canon_root`).
                        cur = fs::canonicalize(&cur).map_err(|_| outside_err())?;
                    }
                }
            }
        }

        if !cur.starts_with(canon_root) {
            return Err(outside_err());
        }
        Ok(cur)
    } else {
        let mut cur = canon_root.to_path_buf();
        for comp in target.components() {
            match comp {
                Component::CurDir => {}
                Component::ParentDir => {
                    if cur == canon_root {
                        return Err(outside_err());
                    }
                    if !cur.pop() || !cur.starts_with(canon_root) {
                        return Err(outside_err());
                    }
                }
                Component::Normal(seg) => {
                    cur.push(seg);
                    if cur.symlink_metadata().is_ok() {
                        // Dangling symlink or symlink escaping root fails here.
                        cur = fs::canonicalize(&cur).map_err(|_| outside_err())?;
                        if !cur.starts_with(canon_root) {
                            return Err(outside_err());
                        }
                    }
                }
                Component::Prefix(_) | Component::RootDir => {
                    return Err(outside_err());
                }
            }
        }

        if !cur.starts_with(canon_root) {
            return Err(outside_err());
        }
        Ok(cur)
    }
}

/// Converts a path inside `canon_root` into a normalized forward-slash relative path for IPC.
pub fn to_relative_slash_path(canon_root: &Path, path: &Path) -> String {
    let rel = path.strip_prefix(canon_root).unwrap_or(path);
    let mut parts: Vec<String> = Vec::new();
    for comp in rel.components() {
        if let Component::Normal(seg) = comp {
            parts.push(seg.to_string_lossy().into_owned());
        }
    }
    parts.join("/")
}

/// Strips Windows verbatim path prefix (`\\?\` or `\\?\UNC\`) for clean UI display.
pub fn strip_windows_verbatim_prefix(path: &Path) -> String {
    let raw = path.display().to_string();
    if let Some(unc) = raw.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else if let Some(stripped) = raw.strip_prefix(r"\\?\") {
        stripped.to_string()
    } else {
        raw
    }
}

/// Detects a canonical lowercase language identifier from a file's name or extension.
pub fn detect_language(path: &Path) -> String {
    if let Some(file_name) = path.file_name().and_then(|n| n.to_str()) {
        let lower_name = file_name.to_ascii_lowercase();
        match lower_name.as_str() {
            "dockerfile" | "containerfile" => return "dockerfile".to_string(),
            "makefile" | "gnumakefile" => return "makefile".to_string(),
            "cmakelists.txt" => return "cmake".to_string(),
            "cargo.lock" => return "toml".to_string(),
            ".gitignore" | ".ignore" | ".dockerignore" | ".prettierignore" | ".eslintignore" => {
                return "gitignore".to_string();
            }
            ".gitattributes" | ".editorconfig" | ".npmrc" | ".yarnrc" => return "ini".to_string(),
            ".env" => return "dotenv".to_string(),
            ".bashrc" | ".zshrc" | ".profile" | ".bash_profile" => return "shell".to_string(),
            "justfile" => return "makefile".to_string(),
            "caddyfile" => return "caddy".to_string(),
            "nginx.conf" => return "nginx".to_string(),
            "codeowners" => return "codeowners".to_string(),
            "gemfile" | "rakefile" | "podfile" => return "ruby".to_string(),
            "go.mod" | "go.sum" => return "go".to_string(),
            "build.gradle" | "settings.gradle" => return "groovy".to_string(),
            _ => {}
        }

        if lower_name.starts_with(".env.") {
            return "dotenv".to_string();
        }
        if lower_name.starts_with("dockerfile.") {
            return "dockerfile".to_string();
        }
        if lower_name.starts_with("nginx") && lower_name.ends_with(".conf") {
            return "nginx".to_string();
        }
    }

    let ext = match path.extension().and_then(|e| e.to_str()) {
        Some(ext) => ext.to_ascii_lowercase(),
        None => return "plaintext".to_string(),
    };

    let lang = match ext.as_str() {
        "rs" => "rust",
        "ts" | "mts" | "cts" => "typescript",
        "tsx" => "tsx",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "jsx",
        "json" => "json",
        "jsonc" | "json5" => "jsonc",
        "jsonl" | "ndjson" => "jsonl",
        "toml" => "toml",
        "yaml" | "yml" => "yaml",
        "md" | "markdown" | "mdx" => "markdown",
        "adoc" | "asciidoc" => "asciidoc",
        "rst" => "rst",
        "html" | "htm" => "html",
        "css" => "css",
        "scss" | "sass" => "scss",
        "less" => "less",
        "py" | "pyi" | "pyw" => "python",
        "go" => "go",
        "java" => "java",
        "kt" | "kts" => "kotlin",
        "groovy" | "gradle" => "groovy",
        "c" | "h" => "c",
        "cpp" | "cc" | "cxx" | "hpp" | "hh" | "hxx" => "cpp",
        "cs" => "csharp",
        "fs" | "fsx" | "fsi" => "fsharp",
        "sql" | "ddl" | "dml" | "psql" | "mysql" | "sqlite" | "hql" | "plsql" => "sql",
        "sh" | "bash" | "zsh" | "fish" => "shell",
        "ps1" | "psm1" | "psd1" => "powershell",
        "bat" | "cmd" => "batch",
        "xml" | "plist" | "xaml" | "csproj" | "vbproj" | "wix" | "wxs" | "xsd" | "xsl" => "xml",
        "svg" => "svg",
        "ini" | "cfg" | "conf" | "gitconfig" | "editorconfig" => "ini",
        "properties" => "properties",
        "env" => "dotenv",
        "http" | "rest" => "http",
        "kdl" => "kdl",
        "cue" => "cue",
        "nginx" => "nginx",
        "caddy" => "caddy",
        "graphql" | "gql" => "graphql",
        "vue" => "vue",
        "svelte" => "svelte",
        "astro" => "astro",
        "php" => "php",
        "rb" => "ruby",
        "swift" => "swift",
        "zig" => "zig",
        "lua" => "lua",
        "dart" => "dart",
        "ex" | "exs" => "elixir",
        "erl" | "hrl" => "erlang",
        "hs" | "lhs" => "haskell",
        "ml" | "mli" => "ocaml",
        "clj" | "cljs" | "cljc" | "edn" => "clojure",
        "scala" | "sc" => "scala",
        "jl" => "julia",
        "r" => "r",
        "sol" => "solidity",
        "wgsl" => "wgsl",
        "glsl" | "vert" | "frag" | "geom" | "comp" => "glsl",
        "tex" | "sty" | "cls" | "bib" => "latex",
        "asm" | "s" => "assembly",
        "cmake" => "cmake",
        "proto" => "proto",
        "prisma" => "prisma",
        "nix" => "nix",
        "tf" | "tfvars" | "hcl" => "terraform",
        "diff" | "patch" => "diff",
        "log" => "log",
        "csv" => "csv",
        "tsv" => "tsv",
        "txt" => "plaintext",
        // Binary, media, office, and archive formats
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" | "avif" => "image",
        "pdf" => "pdf",
        "xlsx" => "xlsx",
        "docx" => "docx",
        "zip" | "jar" | "whl" | "apk" | "war" => "archive",
        "wasm" => "wasm",
        _ => "plaintext",
    };

    lang.to_string()
}
