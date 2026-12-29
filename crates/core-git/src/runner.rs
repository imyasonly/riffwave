use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::Instant;

use chrono::Local;
use serde::{Deserialize, Serialize};

use crate::error::{GitError, Result};

/// Structured record of a real `git` subprocess executed by `core-git`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommandLogEntry {
    pub id: String,
    pub timestamp: String,
    pub cwd: String,
    pub command: String,
    pub args: Vec<String>,
    pub exit_code: i32,
    pub duration_ms: u64,
    pub stdout: String,
    pub stderr: String,
    pub category: String,
    pub is_readonly: bool,
}

type GitCommandObserver = Arc<dyn Fn(GitCommandLogEntry) + Send + Sync>;

static GIT_OBSERVER: OnceLock<GitCommandObserver> = OnceLock::new();
static GIT_LOG_SEQ: AtomicU64 = AtomicU64::new(1);

/// Registers a global observer notified whenever `core-git` executes a `git` command.
pub fn set_git_command_observer(observer: GitCommandObserver) {
    let _ = GIT_OBSERVER.set(observer);
}

fn truncate_utf8_safe(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…\n[输出已截断，共 {} 字节]", &input[..end], input.len())
}

fn classify_git_command(args: &[&str]) -> (&'static str, bool) {
    // 路径和输出格式选项位于子命令之前，分类时跳过这些全局参数。
    let mut args = args;
    while let ["--literal-pathspecs", rest @ ..] | ["-c", _, rest @ ..] = args {
        args = rest;
    }
    let sub = args.first().copied().unwrap_or("");
    let sub2 = args.get(1).copied().unwrap_or("");
    match sub {
        "fetch" | "pull" | "push" | "ls-remote" => ("remote", false),
        "remote" => {
            if args.is_empty()
                || sub2 == "-v"
                || sub2 == "show"
                || sub2 == "get-url"
                || args.len() == 1
            {
                ("query", true)
            } else {
                ("remote", false)
            }
        }
        "commit" | "revert" | "cherry-pick" | "reset" => ("commit", false),
        "checkout" | "switch" => ("branch", false),
        "branch" => {
            let mutating = args.iter().any(|a| {
                matches!(
                    *a,
                    "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "--delete" | "--move" | "--set-upstream-to" | "-u"
                )
            }) || (!sub2.is_empty() && !sub2.starts_with('-'));
            if mutating {
                ("branch", false)
            } else {
                ("query", true)
            }
        }
        "tag" => {
            let mutating = args.iter().any(|a| matches!(*a, "-d" | "-a" | "-s" | "-m"))
                || (!sub2.is_empty() && !sub2.starts_with('-') && sub2 != "-l");
            if mutating {
                ("branch", false)
            } else {
                ("query", true)
            }
        }
        "worktree" => {
            if sub2 == "list" {
                ("query", true)
            } else {
                ("branch", false)
            }
        }
        "merge" | "rebase" | "apply" | "am" => ("merge", false),
        "stash" => {
            if matches!(sub2, "list" | "show") {
                ("query", true)
            } else {
                ("stash", false)
            }
        }
        "add" | "rm" | "restore" | "clean" | "init" | "update-ref" => ("index", false),
        "config" => {
            let readonly = args
                .iter()
                .any(|a| matches!(*a, "--get" | "--list" | "-l" | "--get-all" | "--get-regexp"));
            if readonly {
                ("query", true)
            } else {
                ("index", false)
            }
        }
        "status" | "rev-parse" | "log" | "diff" | "show" | "ls-files" | "for-each-ref"
        | "blame" | "reflog" | "cat-file" | "symbolic-ref" | "merge-base" | "check-ignore"
        | "rev-list" | "diff-tree" | "shortlog" => ("query", true),
        _ => ("other", false),
    }
}

/// Captured output from a Git subprocess command (such as fetch/pull/push).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommandOutput {
    pub stdout: String,
    pub stderr: String,
    pub exit_code: i32,
}

/// Raw bytes output from an internal Git invocation.
#[derive(Debug, Clone)]
pub(crate) struct RawCommandOutput {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub exit_code: i32,
}

/// Handle to a discovered Git repository on disk.
///
/// All operations execute safe system `git` subprocesses rooted at `root`,
/// preserving 100% compatibility with user SSH keys, GPG signing, LFS, and hooks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitRepo {
    root: PathBuf,
    git_dir: PathBuf,
    git_common_dir: PathBuf,
}

impl GitRepo {
    /// Discovers the enclosing Git repository starting from `path` (which may be
    /// the repo root, any subdirectory, or a file inside the repo).
    pub fn discover(path: impl AsRef<Path>) -> Result<Self> {
        let input = path.as_ref();
        let search_dir = if input.is_file() {
            input.parent().unwrap_or(input)
        } else {
            input
        };

        if !search_dir.exists() {
            return Err(GitError::NotARepository(input.display().to_string()));
        }

        let out = run_git_in_dir(
            search_dir,
            &[
                "rev-parse",
                "--show-toplevel",
                "--git-dir",
                "--git-common-dir",
            ],
            None,
            &[],
        )?;

        if out.exit_code != 0 {
            return Err(GitError::NotARepository(input.display().to_string()));
        }

        let stdout = String::from_utf8_lossy(&out.stdout);
        let mut lines = stdout.lines();
        let toplevel_raw = lines
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| GitError::NotARepository(input.display().to_string()))?;
        let git_dir_raw = lines
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| GitError::ParseError("missing --git-dir output".into()))?;
        let git_common_raw = lines
            .next()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(git_dir_raw);

        let abs_search_dir = if search_dir.is_absolute() {
            normalize_host_path(&search_dir.to_string_lossy())
        } else {
            let cwd = std::env::current_dir()?;
            normalize_host_path(&cwd.join(search_dir).to_string_lossy())
        };

        let root = normalize_host_path(toplevel_raw);
        let git_dir = resolve_git_meta_path(&abs_search_dir, git_dir_raw);
        let git_common_dir = resolve_git_meta_path(&abs_search_dir, git_common_raw);

        Ok(Self {
            root,
            git_dir,
            git_common_dir,
        })
    }

    /// Alias for [`GitRepo::discover`].
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::discover(path)
    }

    /// Initializes a new Git repository at `path` and returns a handle to it.
    pub fn init(path: impl AsRef<Path>, default_branch: Option<&str>) -> Result<Self> {
        let dir = path.as_ref();
        std::fs::create_dir_all(dir)?;
        let mut args = vec!["init"];
        if let Some(branch) = default_branch {
            let valid = validate_git_arg("default branch", branch)?;
            args.push("-b");
            args.push(valid);
        }
        let out = run_git_in_dir(dir, &args, None, &[])?;
        if out.exit_code != 0 {
            return Err(GitError::CommandFailed {
                command: format!("git {}", args.join(" ")),
                code: out.exit_code,
                stderr: out.stderr.trim().to_string(),
            });
        }
        Self::discover(dir)
    }

    /// Working tree root directory.
    pub fn root(&self) -> &Path {
        &self.root
    }

    /// The repository's `.git` directory (or worktree-specific gitdir).
    pub fn git_dir(&self) -> &Path {
        &self.git_dir
    }

    /// The shared `.git` directory across linked worktrees.
    pub fn git_common_dir(&self) -> &Path {
        &self.git_common_dir
    }

    /// Returns `true` if `HEAD` resolves to a valid commit (i.e. not an unborn repository).
    pub fn has_head(&self) -> bool {
        self.run_git_raw(&["rev-parse", "--verify", "--quiet", "HEAD"], None, &[])
            .map(|o| o.exit_code == 0)
            .unwrap_or(false)
    }

    /// Runs a git command and returns raw stdout bytes on success.
    pub(crate) fn run_git(&self, args: &[&str]) -> Result<Vec<u8>> {
        self.run_git_with_options(args, None, &[])
    }

    /// Runs a git command and returns UTF-8 stdout on success.
    pub(crate) fn run_git_text(&self, args: &[&str]) -> Result<String> {
        let bytes = self.run_git(args)?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Runs a git command with stdin data and returns UTF-8 stdout on success.
    pub(crate) fn run_git_with_stdin(&self, args: &[&str], stdin: &[u8]) -> Result<String> {
        let bytes = self.run_git_with_options(args, Some(stdin), &[])?;
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    }

    /// Runs a git command with extra environment variables and returns raw stdout bytes on success.
    pub(crate) fn run_git_with_env(&self, args: &[&str], envs: &[(&str, &str)]) -> Result<Vec<u8>> {
        self.run_git_with_options(args, None, envs)
    }

    /// Runs a git command with optional stdin and extra environment variables, failing on non-zero exit.
    pub(crate) fn run_git_with_options(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        envs: &[(&str, &str)],
    ) -> Result<Vec<u8>> {
        let out = self.run_git_raw(args, stdin, envs)?;
        if out.exit_code != 0 {
            return Err(GitError::CommandFailed {
                command: format!("git {}", args.join(" ")),
                code: out.exit_code,
                stderr: out.stderr.trim().to_string(),
            });
        }
        Ok(out.stdout)
    }

    /// Runs a git command and returns exit code + stdout + stderr without treating non-zero exit as error.
    pub(crate) fn run_git_raw(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        envs: &[(&str, &str)],
    ) -> Result<RawCommandOutput> {
        run_git_in_dir(&self.root, args, stdin, envs)
    }

    /// Resolves a repository-relative path safely inside `self.root`, rejecting path traversal.
    pub(crate) fn resolve_repo_path(&self, rel_path: &str) -> Result<PathBuf> {
        let normalized = normalize_git_path(rel_path)?;
        let mut full = self.root.clone();
        for segment in normalized.split('/') {
            full.push(segment);
        }
        Ok(full)
    }
}

/// Validates a user-supplied Git ref, branch, remote, or OID argument to prevent
/// CLI option injection (rejects empty strings, leading `-`, NUL, and line breaks).
pub(crate) fn validate_git_arg<'a>(label: &str, value: &'a str) -> Result<&'a str> {
    let trimmed = value.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('-')
        || trimmed.contains(['\0', '\r', '\n'])
    {
        return Err(GitError::InvalidOperation(format!(
            "invalid {label}: `{value}`"
        )));
    }
    Ok(trimmed)
}

/// Normalizes a repo-relative path to POSIX forward slashes and rejects traversal / absolute paths.
pub(crate) fn normalize_git_path(path: &str) -> Result<String> {
    if path.is_empty() || path.contains('\0') {
        return Err(GitError::InvalidPath(path.to_string()));
    }

    let replaced = path.replace('\\', "/");
    let trimmed = replaced.trim_end_matches('/');
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return Err(GitError::InvalidPath(path.to_string()));
    }

    let mut parts = Vec::new();
    for (idx, seg) in trimmed.split('/').enumerate() {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." {
            return Err(GitError::InvalidPath(path.to_string()));
        }
        if idx == 0 && seg.len() == 2 && seg.as_bytes()[1] == b':' {
            return Err(GitError::InvalidPath(path.to_string()));
        }
        parts.push(seg);
    }

    if parts.is_empty() {
        return Err(GitError::InvalidPath(path.to_string()));
    }

    Ok(parts.join("/"))
}

/// Converts a Git-reported host path (e.g. `D:/foo/bar`) into a clean native `PathBuf`.
pub(crate) fn normalize_host_path(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    #[cfg(windows)]
    let cleaned = trimmed.strip_prefix(r"\\?\").unwrap_or(trimmed);
    #[cfg(not(windows))]
    let cleaned = trimmed;

    let path = Path::new(cleaned);
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if out.as_os_str().is_empty() {
        PathBuf::from(cleaned)
    } else {
        out
    }
}

fn resolve_git_meta_path(base_dir: &Path, raw: &str) -> PathBuf {
    let candidate = normalize_host_path(raw);
    if candidate.is_absolute() {
        candidate
    } else {
        normalize_host_path(&base_dir.join(candidate).to_string_lossy())
    }
}

/// Formats a filesystem path using forward slashes for POSIX `sh` scripts on all platforms.
pub(crate) fn path_to_posix_string(path: &Path) -> String {
    let raw = path.to_string_lossy();
    #[cfg(windows)]
    let raw = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
    raw.replace('\\', "/")
}

/// Single-quotes a string for POSIX `/bin/sh`.
pub(crate) fn sh_single_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\"'\"'"))
}

pub(crate) fn run_git_in_dir(
    dir: &Path,
    args: &[&str],
    stdin_data: Option<&[u8]>,
    envs: &[(&str, &str)],
) -> Result<RawCommandOutput> {
    let mut cmd = Command::new("git");
    cmd.current_dir(dir)
        .arg("--no-pager")
        .arg("-c")
        .arg("core.quotepath=false")
        .arg("-c")
        .arg("color.ui=false")
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("LC_MESSAGES", "C")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    if stdin_data.is_some() {
        cmd.stdin(Stdio::piped());
    } else {
        cmd.stdin(Stdio::null());
    }

    for (key, val) in envs {
        cmd.env(key, val);
    }

    configure_platform_command(&mut cmd);

    let started = Instant::now();
    let mut child = cmd.spawn()?;
    let output = if let Some(bytes) = stdin_data {
        let maybe_stdin = child.stdin.take();
        let (wait_res, write_res) = std::thread::scope(|s| {
            let writer_handle = maybe_stdin.map(|mut child_stdin| {
                s.spawn(move || {
                    let res = child_stdin.write_all(bytes);
                    drop(child_stdin);
                    res
                })
            });
            let wait_res = child.wait_with_output();
            let write_res = writer_handle
                .and_then(|h| h.join().ok())
                .unwrap_or(Ok(()));
            (wait_res, write_res)
        });
        let output = wait_res?;
        if let Err(err) = write_res {
            if err.kind() != std::io::ErrorKind::BrokenPipe && output.status.success() {
                return Err(err.into());
            }
        }
        output
    } else {
        child.wait_with_output()?
    };
    let duration_ms = started.elapsed().as_millis() as u64;
    let exit_code = output.status.code().unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&output.stderr).into_owned();

    if let Some(observer) = GIT_OBSERVER.get() {
        let (category, is_readonly) = classify_git_command(args);
        let max_bytes = if !is_readonly || exit_code != 0 {
            64 * 1024
        } else {
            4 * 1024
        };
        let seq = GIT_LOG_SEQ.fetch_add(1, Ordering::Relaxed);
        let stdout_preview = if is_readonly && exit_code == 0 {
            String::new()
        } else {
            truncate_utf8_safe(&String::from_utf8_lossy(&output.stdout), max_bytes)
        };
        let stderr_preview = truncate_utf8_safe(&stderr, max_bytes);
        observer(GitCommandLogEntry {
            id: format!("gitlog-{seq}"),
            timestamp: Local::now().format("%H:%M:%S").to_string(),
            cwd: dir.to_string_lossy().into_owned(),
            command: format!("git {}", args.join(" ")),
            args: args.iter().map(|s| (*s).to_string()).collect(),
            exit_code,
            duration_ms,
            stdout: stdout_preview,
            stderr: stderr_preview,
            category: category.to_string(),
            is_readonly,
        });
    }

    Ok(RawCommandOutput {
        stdout: output.stdout,
        stderr,
        exit_code,
    })
}

#[cfg(windows)]
fn configure_platform_command(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn configure_platform_command(_cmd: &mut Command) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_and_validates_git_paths() {
        assert_eq!(normalize_git_path(r"src\main.rs").unwrap(), "src/main.rs");
        assert_eq!(normalize_git_path("./a/b/c.txt").unwrap(), "a/b/c.txt");
        assert!(normalize_git_path("../secret.txt").is_err());
        assert!(normalize_git_path("a/../b.txt").is_err());
        assert!(normalize_git_path("/etc/passwd").is_err());
        assert!(normalize_git_path(r"C:\Windows\win.ini").is_err());
        assert!(normalize_git_path("").is_err());
    }

    #[test]
    fn rejects_option_injection_git_args() {
        assert_eq!(validate_git_arg("branch", "main").unwrap(), "main");
        assert_eq!(
            validate_git_arg("branch", "feat/ok-name").unwrap(),
            "feat/ok-name"
        );
        assert!(validate_git_arg("remote", "--upload-pack=calc").is_err());
        assert!(validate_git_arg("branch", "-D").is_err());
        assert!(validate_git_arg("ref", "  --all  ").is_err());
        assert!(validate_git_arg("ref", "").is_err());
        assert!(validate_git_arg("ref", "main\n--all").is_err());
    }

    #[test]
    fn classifies_git_commands_accurately() {
        assert_eq!(classify_git_command(&["--literal-pathspecs", "-c", "core.quotePath=false", "diff"]), ("query", true));
        assert_eq!(classify_git_command(&["--literal-pathspecs", "add", "-A"]), ("index", false));
        assert_eq!(classify_git_command(&["pull", "--ff-only"]), ("remote", false));
        assert_eq!(classify_git_command(&["push", "origin", "main"]), ("remote", false));
        assert_eq!(classify_git_command(&["fetch", "--all"]), ("remote", false));
        assert_eq!(classify_git_command(&["status", "--porcelain=v2"]), ("query", true));
        assert_eq!(classify_git_command(&["remote", "-v"]), ("query", true));
        assert_eq!(classify_git_command(&["branch", "-D", "old"]), ("branch", false));
        assert_eq!(classify_git_command(&["stash", "list"]), ("query", true));
        assert_eq!(classify_git_command(&["stash", "push"]), ("stash", false));
    }

    #[test]
    fn truncates_utf8_safely() {
        let s = "中文日志内容测试";
        let t = truncate_utf8_safe(s, 7);
        assert!(t.starts_with("中文"));
        assert!(t.contains("输出已截断"));
    }

    #[test]
    fn handles_large_stdin_without_pipe_deadlock() {
        let payload = vec![b'x'; 256 * 1024];
        let out = run_git_in_dir(
            &std::env::temp_dir(),
            &["hash-object", "--stdin"],
            Some(&payload),
            &[],
        )
        .expect("git hash-object with 256 KiB stdin should not deadlock");
        assert_eq!(out.exit_code, 0, "stderr: {}", out.stderr);
        let oid = String::from_utf8_lossy(&out.stdout).trim().to_string();
        assert_eq!(oid.len(), 40);
    }
}
