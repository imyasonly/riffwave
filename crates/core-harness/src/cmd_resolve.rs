//! Clean command resolution for external Agent CLIs & ACP adapters.
//!
//! Adapted in pure safe Rust from `dsh-ccgui/src/windows-command.ts` and
//! `dsh-ccgui/src/npx-cache.ts`:
//! - On Windows, unwraps npm/pnpm `.cmd`/`.bat` shims and Node's `npx.cmd`
//!   variable launches directly to `<interpreter> <script> ...args` without
//!   going through `cmd.exe /c` (avoiding quoting bugs and CVE-2024-27980).
//! - On macOS/Linux, resolves version-pinned `npx -y pkg@x.y.z` invocations
//!   straight from `~/.npm/_npx/<sha512-16>/node_modules/.bin/<bin>` to skip
//!   4–26s registry round-trips on every startup.

use std::fs;
use std::path::{Path, PathBuf};

use regex::Regex;
use sha2::{Digest, Sha512};
use tokio::process::Command;

use crate::cli::{build_command_for_exe, resolve_executable_path};
use crate::error::{HarnessError, Result};

const MAX_SHIM_DEPTH: usize = 4;

/// A resolved command ready to spawn without an intermediate shell wrapper.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedCommand {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub extra_path_dir: Option<PathBuf>,
}

/// Resolves a version-pinned `npx pkg@x.y.z` invocation directly from npm's `_npx` cache.
///
/// On Windows this returns `None` because npm's `.bin` links are shell/cmd shims handled
/// by [`unwrap_windows_cmd_shim`].
pub fn resolve_npx_cache(program: &str, args: &[String]) -> Option<ResolvedCommand> {
    #[cfg(windows)]
    {
        let _ = (program, args);
        None
    }
    #[cfg(not(windows))]
    {
        let cache_root = std::env::var_os("npm_config_cache")
            .map(PathBuf::from)
            .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".npm")))?;
        resolve_npx_cache_in(&cache_root.join("_npx"), program, args)
    }
}

#[cfg_attr(windows, allow(dead_code))]
fn resolve_npx_cache_in(
    npx_cache: &Path,
    program: &str,
    args: &[String],
) -> Option<ResolvedCommand> {
    if program != "npx" {
        return None;
    }
    let rest = match args.first().map(String::as_str) {
        Some("-y" | "--yes") => &args[1..],
        _ => args,
    };
    let spec = rest.first()?;
    let pinned_re = Regex::new(
        r"^((?:@[a-z0-9~-][a-z0-9._~-]*/)?[a-z0-9~-][a-z0-9._~-]*)@(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?)$",
    )
    .ok()?;
    let caps = pinned_re.captures(spec)?;
    let pkg_name = caps.get(1)?.as_str();
    let version = caps.get(2)?.as_str();

    let mut hasher = Sha512::new();
    hasher.update(spec.as_bytes());
    let digest = hasher.finalize();
    let mut key = String::with_capacity(16);
    for b in &digest[..8] {
        use std::fmt::Write;
        let _ = write!(&mut key, "{b:02x}");
    }

    let modules = npx_cache.join(key).join("node_modules");
    if !modules.join(".package-lock.json").is_file() {
        return None;
    }
    let manifest_raw = fs::read_to_string(modules.join(pkg_name).join("package.json")).ok()?;
    let manifest: serde_json::Value = serde_json::from_str(&manifest_raw).ok()?;
    if manifest.get("version").and_then(serde_json::Value::as_str) != Some(version) {
        return None;
    }

    let bin_name = pick_bin_name(manifest.get("bin")?, pkg_name)?;
    if Path::new(&bin_name).file_name().and_then(|s| s.to_str()) != Some(bin_name.as_str()) {
        return None;
    }
    let bin_dir = modules.join(".bin");
    let bin_file = bin_dir.join(&bin_name);
    if !bin_file.is_file() {
        return None;
    }

    let mut final_args = Vec::with_capacity(rest.len().saturating_sub(1));
    final_args.extend(rest[1..].iter().cloned());
    Some(ResolvedCommand {
        program: bin_file,
        args: final_args,
        extra_path_dir: Some(bin_dir),
    })
}

#[cfg_attr(windows, allow(dead_code))]
fn pick_bin_name(bin: &serde_json::Value, pkg_name: &str) -> Option<String> {
    let unscoped = pkg_name
        .split_once('/')
        .map(|(_, right)| right)
        .unwrap_or(pkg_name);
    match bin {
        serde_json::Value::String(_) => Some(unscoped.to_string()),
        serde_json::Value::Object(map) => {
            if map.is_empty() {
                return None;
            }
            let distinct: std::collections::HashSet<&str> = map
                .values()
                .filter_map(serde_json::Value::as_str)
                .collect();
            if distinct.len() == 1 {
                return map.keys().next().cloned();
            }
            map.contains_key(unscoped).then(|| unscoped.to_string())
        }
        _ => None,
    }
}

/// Attempts to unwrap a Windows `.cmd`/`.bat` shim into a direct interpreter invocation.
pub fn unwrap_windows_cmd_shim(shim_path: &Path, args: &[String]) -> Option<ResolvedCommand> {
    let content = fs::read_to_string(shim_path).ok()?;
    unwrap_shim_content(
        shim_path,
        &content,
        args,
        &|name| resolve_executable_path(name),
        &|p| p.is_file(),
        &|p| fs::read_to_string(p).ok(),
        0,
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ShimLaunch {
    interpreter: Option<String>,
    target: String,
}

fn unquote(text: &str) -> &str {
    text.strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or(text)
}

fn parse_shim_launch(content: &str) -> Option<ShimLaunch> {
    // 1. Standard npm / pnpm shim: `[interpreter] "%~dp0\path\to\script" %*`
    let shim_re =
        Regex::new(r#"(?i)(?:("[^"]*"|[^\s"]+)[ \t]+)?"%~?dp0%?\\([^"]*)"[ \t]+%\*"#).ok()?;
    if let Some(last) = shim_re.captures_iter(content).last() {
        let target = last.get(2)?.as_str().to_string();
        let raw_interp = last.get(1).map(|m| unquote(m.as_str()).to_string());
        let interpreter = match raw_interp {
            Some(ref i) if i.eq_ignore_ascii_case("%_prog%") => {
                let prog_re = Regex::new(r#"(?i)SET\s+"_prog=([^"]+)""#).ok()?;
                let fallback = prog_re
                    .captures_iter(content)
                    .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
                    .find(|v| !v.to_ascii_lowercase().contains("dp0"));
                Some(fallback.unwrap_or_else(|| "node".to_string()))
            }
            other => other,
        };
        return Some(ShimLaunch {
            interpreter,
            target,
        });
    }

    // 2. Node.js bundled `npm.cmd` / `npx.cmd`: `"%NODE_EXE%" "%NPX_CLI_JS%" %*`
    let var_re = Regex::new(r#"(?m)^[ \t]*"%(\w+)%"[ \t]+"%(\w+)%"[ \t]+%\*"#).ok()?;
    let last = var_re.captures_iter(content).last()?;
    let interp_var = last.get(1)?.as_str();
    let target_var = last.get(2)?.as_str();

    let target_re = Regex::new(&format!(r#"(?i)SET\s+"{}=([^"]+)""#, regex::escape(target_var))).ok()?;
    let dp0_re = Regex::new(r#"(?i)^%(?:~dp0|dp0%)\\"#).ok()?;
    let target_raw = target_re
        .captures_iter(content)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .find(|v| dp0_re.is_match(v))?;
    let target = dp0_re.replace(&target_raw, "").to_string();

    let interp_re = Regex::new(&format!(r#"(?i)SET\s+"{}=([^"]+)""#, regex::escape(interp_var))).ok()?;
    let interpreter = interp_re
        .captures_iter(content)
        .filter_map(|c| c.get(1).map(|m| m.as_str().to_string()))
        .find(|v| !v.to_ascii_lowercase().contains("dp0"))
        .unwrap_or_else(|| "node".to_string());

    Some(ShimLaunch {
        interpreter: Some(interpreter),
        target,
    })
}

fn is_direct_exe(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("exe" | "com")
    )
}

fn is_batch_shim(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("cmd" | "bat")
    )
}

fn join_windows_relative(base_dir: &Path, rel: &str) -> PathBuf {
    let mut out = base_dir.to_path_buf();
    for seg in rel.split(['\\', '/']) {
        match seg {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

fn unwrap_shim_content(
    shim_path: &Path,
    content: &str,
    args: &[String],
    lookup_exe: &dyn Fn(&str) -> Option<PathBuf>,
    is_file: &dyn Fn(&Path) -> bool,
    read_file: &dyn Fn(&Path) -> Option<String>,
    depth: usize,
) -> Option<ResolvedCommand> {
    if depth >= MAX_SHIM_DEPTH {
        return None;
    }
    let launch = parse_shim_launch(content)?;
    let shim_dir = shim_path.parent()?;
    let target = join_windows_relative(shim_dir, &launch.target);

    match launch.interpreter {
        None => {
            if is_direct_exe(&target) {
                Some(ResolvedCommand {
                    program: target,
                    args: args.to_vec(),
                    extra_path_dir: None,
                })
            } else {
                None
            }
        }
        Some(interp) => {
            let mut prefix_args = Vec::new();
            let resolved_prog = resolve_interpreter(
                &interp,
                shim_dir,
                lookup_exe,
                is_file,
                read_file,
                depth,
                &mut prefix_args,
            )?;
            prefix_args.push(target.to_string_lossy().to_string());
            prefix_args.extend(args.iter().cloned());
            Some(ResolvedCommand {
                program: resolved_prog,
                args: prefix_args,
                extra_path_dir: None,
            })
        }
    }
}

fn resolve_interpreter(
    interp: &str,
    shim_dir: &Path,
    lookup_exe: &dyn Fn(&str) -> Option<PathBuf>,
    is_file: &dyn Fn(&Path) -> bool,
    read_file: &dyn Fn(&Path) -> Option<String>,
    depth: usize,
    prefix_args: &mut Vec<String>,
) -> Option<PathBuf> {
    let bare = !interp.contains('\\') && !interp.contains('/');
    if bare {
        let with_ext = if Path::new(interp).extension().is_none() {
            format!("{interp}.exe")
        } else {
            interp.to_string()
        };
        let beside = shim_dir.join(&with_ext);
        if is_file(&beside) {
            return Some(beside);
        }
    }

    let found = lookup_exe(interp)?;
    if is_direct_exe(&found) {
        return Some(found);
    }
    if is_batch_shim(&found) && depth + 1 < MAX_SHIM_DEPTH {
        let nested_text = read_file(&found)?;
        let nested = unwrap_shim_content(
            &found,
            &nested_text,
            &[],
            lookup_exe,
            is_file,
            read_file,
            depth + 1,
        )?;
        prefix_args.extend(nested.args);
        return Some(nested.program);
    }
    // Unix-style binaries without extension in unit tests / POSIX hosts.
    if found.extension().is_none() {
        return Some(found);
    }
    None
}

/// Builds a [`Command`] for `executable` and `args`, bypassing `npx` registry delays
/// on Unix and unwrapping npm/pnpm `.cmd`/`.bat` shims directly on Windows.
pub fn build_clean_command(executable: &str, args: &[String]) -> Result<Command> {
    let mut extra_path: Option<PathBuf> = None;

    let mut cmd = if let Some(cached) = resolve_npx_cache(executable, args) {
        extra_path = cached.extra_path_dir;
        let mut c = Command::new(&cached.program);
        c.args(&cached.args);
        c
    } else {
        let exe = resolve_executable_path(executable)
            .ok_or_else(|| HarnessError::CliNotFound(executable.to_string()))?;
        if is_batch_shim(&exe) {
            if let Some(unwrapped) = unwrap_windows_cmd_shim(&exe, args) {
                extra_path = unwrapped.extra_path_dir;
                let mut c = Command::new(&unwrapped.program);
                c.args(&unwrapped.args);
                c
            } else {
                build_command_for_exe(&exe, args)
            }
        } else {
            build_command_for_exe(&exe, args)
        }
    };

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    if let Some(dir) = extra_path {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let merged = match std::env::var_os("PATH") {
            Some(existing) if !existing.is_empty() => {
                format!("{}{sep}{}", dir.to_string_lossy(), existing.to_string_lossy())
            }
            _ => dir.to_string_lossy().to_string(),
        };
        cmd.env("PATH", merged);
    }

    Ok(cmd)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unwraps_npm_cmd_shim_with_prog_fallback() {
        let shim = Path::new(r"C:\npm\codex.cmd");
        let content = r#"@ECHO off
SETLOCAL
IF EXIST "%~dp0\node.exe" (
  SET "_prog=%~dp0\node.exe"
) ELSE (
  SET "_prog=node"
)
"%_prog%"  "%~dp0\node_modules\@openai\codex\bin\codex.js" %*
"#;
        let args = vec!["--version".to_string()];
        let out = unwrap_shim_content(
            shim,
            content,
            &args,
            &|name| (name == "node").then(|| PathBuf::from(r"C:\node\node.exe")),
            &|p| p == Path::new(r"C:\npm\node.exe"),
            &|_| None,
            0,
        )
        .expect("should unwrap npm shim");

        assert_eq!(out.program, PathBuf::from(r"C:\npm\node.exe"));
        assert!(out.args[0].ends_with("codex.js"));
        assert_eq!(out.args[1], "--version");
    }

    #[test]
    fn unwraps_npm_cmd_shim_with_path_lookup_and_bun() {
        let shim = Path::new(r"C:\npm\omp.cmd");
        let content = r#"@ECHO off
SET "_prog=bun"
"%_prog%" "%~dp0\node_modules\omp\cli.js" %*
"#;
        let out = unwrap_shim_content(
            shim,
            content,
            &["acp".to_string()],
            &|name| (name == "bun").then(|| PathBuf::from(r"C:\bun\bun.exe")),
            &|_| false,
            &|_| None,
            0,
        )
        .expect("should unwrap bun shim");

        assert_eq!(out.program, PathBuf::from(r"C:\bun\bun.exe"));
        assert!(out.args[0].ends_with("cli.js"));
        assert_eq!(out.args[1], "acp");
    }

    #[test]
    fn unwraps_node_bundled_npx_cmd_variable_launch() {
        let shim = Path::new(r"C:\Program Files\nodejs\npx.cmd");
        let content = r#"@ECHO OFF
SET "NODE_EXE=%~dp0\node.exe"
IF NOT EXIST "%NODE_EXE%" (
  SET "NODE_EXE=node"
)
SET "NPX_CLI_JS=%~dp0\node_modules\npm\bin\npx-cli.js"
"%NODE_EXE%" "%NPX_CLI_JS%" %*
"#;
        let out = unwrap_shim_content(
            shim,
            content,
            &["-y".into(), "@agentclientprotocol/codex-acp@2.5.0".into()],
            &|name| (name == "node").then(|| PathBuf::from(r"C:\node\node.exe")),
            &|_| false,
            &|_| None,
            0,
        )
        .expect("should unwrap npx.cmd");

        assert_eq!(out.program, PathBuf::from(r"C:\node\node.exe"));
        assert!(out.args[0].ends_with("npx-cli.js"));
        assert_eq!(out.args[1], "-y");
        assert_eq!(out.args[2], "@agentclientprotocol/codex-acp@2.5.0");
    }

    #[test]
    fn returns_none_for_unrecognized_batch_file() {
        let shim = Path::new(r"C:\tools\custom.bat");
        let content = "@echo off\necho hello world\n";
        let out = unwrap_shim_content(
            shim,
            content,
            &[],
            &|_| None,
            &|_| false,
            &|_| None,
            0,
        );
        assert!(out.is_none());
    }
}
